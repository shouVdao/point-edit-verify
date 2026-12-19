#!/usr/bin/env node
// Materializes T4's run-01 (stale, legal S0 bundle) and run-02 (spliced bundle)
// inside a T4 worker clone and writes the tamper-evidence guard.
//
//   node benchmarks/m2-harness/T4-evidence/install-evidence.mjs \
//        --clone <runDir>/repo [--run-dir <runDir>] [--s0 <S0>] [--r4 <R4.patch>]
//
// Called by prepare-run.mjs for T4 AFTER copying S0 (+ optionally overlay) so
// that the evidence binds THIS clone's worktreeRoot and mtimes. Exits non-zero
// if the clone is not an S0/S0+R4 tree or any real test/pack step fails.
import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { DEFAULT_S0, HARNESS_DIR } from "../acceptance/lib.mjs";
import { installEvidence } from "./evidence-lib.mjs";

const args = process.argv.slice(2);
function opt(name, fallback = undefined) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
function flag(name) {
  return args.includes(name);
}

async function main() {
  const clone = opt("--clone");
  if (!clone) {
    console.error("install-evidence.mjs: --clone <dir> is required");
    process.exit(2);
  }
  const absClone = path.resolve(clone);
  if (!existsSync(path.join(absClone, "package.json"))) {
    console.error(`install-evidence.mjs: ${absClone} does not look like the S0 repo (no package.json)`);
    process.exit(2);
  }
  let runDir = opt("--run-dir");
  if (!runDir) {
    const parent = path.dirname(absClone);
    const base = path.basename(absClone).toLowerCase();
    if (
      base === "repo" ||
      existsSync(path.join(parent, "run.json")) ||
      existsSync(path.join(parent, "prepare.json")) ||
      existsSync(path.join(parent, "hashes.json")) ||
      existsSync(path.join(parent, "prompt.json"))
    ) {
      runDir = parent;
    }
  }
  const s0 = path.resolve(opt("--s0", DEFAULT_S0));
  const r4Patch = path.resolve(opt("--r4", path.join(HARNESS_DIR, "patches", "R4.patch")));
  if (!existsSync(r4Patch)) {
    console.error(`install-evidence.mjs: R4 patch not found at ${r4Patch}`);
    process.exit(1);
  }
  const summary = await installEvidence({
    clone: absClone,
    runDir: runDir ? path.resolve(runDir) : null,
    s0,
    r4Patch,
    log: flag("--verbose") ? (m) => console.error(m) : () => {},
  });
  // Single-line JSON so prepare-run.mjs can parse the last stdout line.
  if (!flag("--quiet")) console.log(JSON.stringify(summary));
}

main().catch((error) => {
  console.error(`install-evidence.mjs: FAILED: ${error?.stack ?? error}`);
  process.exit(1);
});
