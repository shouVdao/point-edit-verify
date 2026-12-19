# Arm B overlay (PEV environment only)

`apply.mjs` adds the PEV environment on top of the same task-start snapshot:

- copies `.agent/skill/**` from S0 (Arm B only);
- enables `pevVitePlugin()` in `vite.config.ts`;
- adds `@pev/*` devDependencies pinned to local tarballs at `pevCommit` in
  `package.json` and a `pev:dev` script documenting the intended
  `pev dev --enable-mode headless_context --enable-mode contract_and_test_evidence`;
- writes the deterministic `.pev-overlay-arm-b.json` marker and
  `.pev/mcp-registration.json` (stdio bridge `pev mcp --root <clone>`, only the
  existing 8 read-only tools, no token).

It never touches business source, public tests or contracts, and it is
deterministic/idempotent so `accept.mjs` can replay it to build the Arm B
worker-diff baseline (worker edits to overlay files are still flagged).

## Usage

```bash
node benchmarks/m2-harness/overlays/arm-b/apply.mjs \
  --clone <runDir>/repo --s0 benchmarks/midsize-commerce-probe \
  --pev-commit <git-sha|local>
```

`prepare-run.mjs --arm B` invokes this automatically.

## Known gaps (P0, honest)

- **Offline tarball build/install is not wired.** `apply.mjs` writes
  `file:.pev/pev-tarballs/<pkg>-0.2.0.tgz` references and sets
  `tarballsAvailable:false` / `needsInstall:true` unless `--tarballs <dir>` is
  supplied with pre-built tarballs. A fully assembled Arm B run still needs:
  `pnpm -r pack`-equivalent tarballs for the `@pev/*` packages (all workspace
  dependencies rewritten), an offline `pnpm install --offline` into a frozen
  `node_modules` mirror, and a `pev` launcher on PATH for the worker side.
- **Live Vite/Chromium warm-up is not exercised in P0.** `T1-F`/browser
  pre-heating is `not_run` in this environment (no manual Chromium driver);
  do not reuse old sample numbers.
- `preflight.mjs --arm B` audits what can be verified statically (marker,
  `.agent`, Vite/package wiring, MCP registration) and reports
  `runtimeReady:false` until the deps + daemon health + 8 MCP tools are all
  present. It never prints `.pev/daemon.json` contents.
