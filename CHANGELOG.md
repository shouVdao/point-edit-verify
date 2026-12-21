# Changelog

All notable changes to **Point. Edit. Verify. (PEV)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-20

First public GitHub Release of **Point. Edit. Verify. (`@pev/*`)**, combining the complete v0.1/v0.2 core architecture with the v0.3 M1, M1.1, M1.2, and S1–S7 verification reliability hardening.

### Highlights & Core Capabilities

- **Four-Layer Isolated Monorepo (`@pev/*`, 9 publishable packages)**
  - `@pev/protocol` (zero runtime dependencies, types-only ESM contracts)
  - `@pev/core` (pure deterministic transaction engine: UTF-16 anchor verification & unique relocation, `MagicString` localized patching, Oxc syntax validation & static import graph, 8-state & 6-dimension `ChangeVerifier`, L1/L2/L3 journal & post-hoc `write_audit`)
  - `@pev/adapter-react` (React 18/19 native HTML JSX instrumentation, Fiber ownership inspection without `_debugSource`, static Tailwind / explicit `allowedClassHelpers` / inline `style` / static text fast-path)
  - `@pev/adapter-vue` (Vue 3 SFC `<template>` native HTML instrumentation with zero multi-root / `inheritAttrs: false` warnings, runtime ownership inspection, static `class` / `style` / text fast-path, and `@vue/compiler-sfc` post-write validation — verified with real Chromium + Vite 8 E2E in `examples/vue-vite-probe`)
  - `@pev/overlay` (self-contained `dist/boot.js` IIFE bundle with zero `node:*` imports, Shadow DOM inspector/drawer, approximate Tailwind/style preview, runtime observer, Top-Layer Popover Crash Rescue bar, and real-browser external session observer)
  - `@pev/vite` (`apply: "serve"` development-only plugin with production zero-leak guarantee, loopback-protected `/__pev/*` same-origin middleware, versioned `/__pev/hmr-bridge.js` virtual module, and SHA-256 HMR file version broadcast)
  - `@pev/daemon` (`pev` CLI: `dev` / `--headless` / `--enable-mode`, `health`, `mcp`, `report pack`; single Vite supervisor; `0600` `.pev/daemon.json` lockfile; dual-channel Cookie+CSRF / Bearer auth; `ContextRouter`; `VerificationSessionStore`; shared async `WorkspaceBaselineStore`)
  - `@pev/mcp` (stateless `pev-mcp` stdio bridge & Streamable HTTP client exposing 8 strictly read-only / post-hoc / observation MCP tools with zero disk writes and zero shell execution)
  - `@pev/agent-runner` (`PullOnlyAgentBackend`, decision-gated L3 `WorktreeIsolatedAgentBackend`, CLI credential-in-argv blocker, and 3-layer `validatePermissionClaim`)

- **Anti-False-Pass Verification Hardening (v0.3 M1 / M1.1 / M1.2 / S1–S7)**
  - `pev report pack` read-only atomic evidence bundle packer (`--report-file` / `--stdin`) with live SHA-256 + `reportStartTime`/`mtime` anti-forgery checks and `realpath` path containment.
  - Upfront `VerificationPlan` registration at `pev_begin_external_verify` (`failed > inconclusive > incomplete > passed`); `write_audit` alone never grants an overall `passed` verdict.
  - Strict `matchTestToInvariant` (`testId` + `testFile` conjunction, rejects skipped/missing target tests), Vitest suite-setup failure & count-contradiction detection, and direction-sensitive OpenAPI 3.x compatibility diffing with explicit `uncheckedAreas` reporting.
  - Real browser external-session handshake (`POST /api/verify/baseline` replacing placeholder viewports, `409 BASELINE_NOT_READY` enforcement), causal observation sequencing (S1), HMR SHA-256 file version binding & deleted/unreadable file classification (S2), targeted vs. wildcard full-reload attribution (S3), compile-error source attribution (S4), bounded retry queue with dual Agent + Overlay `deliveryFailure` visibility (S5), strict metadata budget pre-fence (S6), and drained shutdown with generation fencing (S7).

- **Release Packaging, CI & Standalone Verification**
  - Deterministic GitHub Release tarball packer (`pnpm release:pack`) with in-memory archive auditing (zero unresolved `workspace:*`, zero leaked `src/`/`test/`/`*.tsbuildinfo`, `dist/boot.js` zero `node:*`, `SHA256SUMS.txt`, `release-manifest.json`, and `pnpm-workspace.overrides.yaml` / `npm-overrides.snippet.json`).
  - Standalone external-project install smoke test (`pnpm release:verify`) proving clean installation outside the monorepo, CLI symlink execution, zero-leak `vite build`, headless `pev dev` + `pev health` + optional peer `@pev/mcp` dynamic loading, and real Vite dev serving.
  - Cross-platform GitHub Actions CI (`.github/workflows/ci.yml`: Ubuntu / Windows / macOS on Node 22 with `pnpm@11.28.5` and `--frozen-lockfile`) and tag-driven GitHub Release pipeline (`.github/workflows/release.yml`).

### Honest Boundaries & Known Limitations

- **Opt-in Mode C (`modes.backendRuntimeObservability`) is NOT implemented**: enabling it intentionally throws `MODE_NOT_IMPLEMENTED`.
- **Runtime & tooling matrix**: requires **Node.js `>= 22.13.0`** (Node 22 LTS+) and **pnpm `11.x`** (`pnpm@11.28.5`) uniformly across workspace development, CI, and published packages.
- **Large monorepo warm-scan performance (F5)**: 10k warm baseline reads and stage timing closed under strict containment; real-browser E2E covers Chromium-compatible browsers (Chrome, Edge, Chromium), while Firefox and WebKit are not yet part of the automated E2E matrix.
- **Benchmark gates (M2 / M2-R / M2-5)**: M2 formal 144/144 gate is adjudicated **`FAIL`** (does not trigger M3); M2-R-3 is dual-tier PASS (does not trigger V04-1 due to M2 FAIL); M2-5 symbol router is `do_not_adopt`; Reference Skill remains `reference_advisory` (never auto-injected). Deterministic value is proven for the frontend static fast-path and mechanical anti-false-pass checks, not as a multi-domain Agent ROI guarantee.
- **License**: distributed under **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)**. See [LICENSE](./LICENSE).
