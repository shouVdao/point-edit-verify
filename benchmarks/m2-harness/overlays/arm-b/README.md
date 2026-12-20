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
# 1) Build commit-pinned offline tarballs + frozen Arm B node_modules mirror (once per pevCommit)
node benchmarks/m2-harness/overlays/arm-b/build-runtime-mirror.mjs

# 2) Prepare an Arm B clone wired to the frozen mirror (copies tarballs to .pev/pev-tarballs & links Arm B node_modules)
node benchmarks/m2-harness/prepare-run.mjs --task T2 --arm B \
  --arm-b-mirror benchmarks/m2-harness/.cache/arm-b-runtime/<pevCommit> \
  --run-dir <runDir>

# Or apply the static overlay only (without offline mirror; needsInstall=true)
node benchmarks/m2-harness/overlays/arm-b/apply.mjs \
  --clone <runDir>/repo --s0 benchmarks/midsize-commerce-probe \
  --pev-commit <git-sha|local>
```

`prepare-run.mjs --arm B` invokes `apply.mjs` automatically; passing
`--arm-b-mirror` (Arm B only — rejected on Arm A) attaches the pre-built
tarballs and frozen Arm B `node_modules` without modifying `pnpm-lock.yaml` or
contaminating S0/Arm A.

## Known gaps (honest)

- **Offline tarball mirror (`build-runtime-mirror.mjs`) is now implemented**
  under `.cache/arm-b-runtime/<pevCommit>/` (gitignored): packs all 8 `@pev/*`
  tarballs, runs offline `pnpm install` with `overrides` + `packageExtensions`
  (`@pev/daemon` -> optional `@pev/mcp`), generates isolated `bin/pev(.cmd)`
  launchers, and passes `@pev/vite` / `pev --help` / `@pev/mcp` smoke checks.
- **Live Vite/Chromium warm-up & isomorphic worker runner** are still separate
  next steps (`T1-F` / formal 2×2 remain `not_run` / `INCONCLUSIVE`).
- `preflight.mjs --arm B --require-daemon --mcp-smoke` now reaches
  `runtimeReady: true` once an Arm B clone is prepared with `--arm-b-mirror`
  and a live `pev dev` daemon is running against that clone. It never prints
  `.pev/daemon.json` contents.
