import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  EditTransactionEngine,
  InMemoryFileSystemPort,
  InMemoryJournalStore,
  OxcSyntaxValidator,
  StaticImportGraph,
  createEditPlan,
} from "@pev/core";
import {
  ReactAstLocator,
  instrumentReactSource,
} from "@pev/adapter-react";

const COMPONENT_RELATIVE_PATHS = [
  "src/components/HeroCard.tsx",
  "src/components/SharedList.tsx",
  "src/components/PortalAndFragment.tsx",
  "src/components/UnicodeCrlfCard.tsx",
  "src/components/DynamicBoundaryCard.tsx",
];

const ALL_SOURCE_RELATIVE_PATHS = [
  "src/main.tsx",
  "src/App.tsx",
  ...COMPONENT_RELATIVE_PATHS,
];

function roundMs(value) {
  return Number(value.toFixed(4));
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) {
    return 0;
  }
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return sortedValues[index];
}

function summarizeSamples(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    iterations: sorted.length,
    minMs: roundMs(sorted[0] ?? 0),
    p50Ms: roundMs(percentile(sorted, 50)),
    p95Ms: roundMs(percentile(sorted, 95)),
    p99Ms: roundMs(percentile(sorted, 99)),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
    meanMs: roundMs(sorted.length > 0 ? sum / sorted.length : 0),
  };
}

async function measureAsync(fn, options) {
  const { warmupIterations, iterations, beforeEach } = options;

  for (let i = 0; i < warmupIterations; i += 1) {
    const context = beforeEach ? await beforeEach(i) : undefined;
    await fn(context, i);
  }

  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const context = beforeEach ? await beforeEach(i + warmupIterations) : undefined;
    const start = performance.now();
    await fn(context, i + warmupIterations);
    const elapsed = performance.now() - start;
    samples.push(elapsed);
  }

  return summarizeSamples(samples);
}

/**
 * Runs deterministic percentile micro-benchmarks against the real
 * `examples/react-vite-tw/src/` fixtures.
 */
export async function runPevBenchmark(options = {}) {
  const warmupIterations =
    typeof options.warmupIterations === "number" && options.warmupIterations >= 0
      ? options.warmupIterations
      : 5;
  const iterations =
    typeof options.iterations === "number" && options.iterations > 0
      ? options.iterations
      : 50;

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const exampleRoot = path.resolve(scriptDir, "..");

  const allSourceFiles = {};
  const componentFiles = {};
  let totalBytes = 0;

  for (const relPath of ALL_SOURCE_RELATIVE_PATHS) {
    const absPath = path.join(exampleRoot, relPath);
    const content = await readFile(absPath, "utf8");
    allSourceFiles[relPath] = content;
    totalBytes += Buffer.byteLength(content, "utf8");
    if (COMPONENT_RELATIVE_PATHS.includes(relPath)) {
      componentFiles[relPath] = content;
    }
  }

  const heroRelPath = "src/components/HeroCard.tsx";
  const heroSource = componentFiles[heroRelPath];
  const heroInstrumented = instrumentReactSource(heroSource, {
    file: heroRelPath,
  });

  const ctaButtonAnchor = heroInstrumented.anchors.find((anchor) =>
    heroSource.slice(anchor.range[0], anchor.range[1]).includes("Launch Workspace")
  );
  if (!ctaButtonAnchor) {
    throw new Error(
      "Failed to locate CTA button SourceAnchor in src/components/HeroCard.tsx"
    );
  }

  const shiftedHeroSource = `// Simulated non-conflicting upstream comment\n${heroSource}`;
  const locator = new ReactAstLocator();
  const syntaxValidator = new OxcSyntaxValidator();

  // Pre-compute a valid static Tailwind EditPlan for the transaction apply benchmark.
  const planFs = new InMemoryFileSystemPort("/project", {
    [heroRelPath]: heroSource,
  });
  const baselinePlanResult = await createEditPlan(
    {
      changeId: "bench-plan-template",
      anchor: ctaButtonAnchor,
      observedInstances: 1,
      staticReferrers: 1,
      payload: {
        operation: "replace_class_token",
        previousToken: "bg-indigo-600",
        nextToken: "bg-emerald-600",
      },
    },
    { fs: planFs, locator }
  );
  if (!baselinePlanResult.ok) {
    throw new Error(
      `Failed to prepare benchmark EditPlan: ${baselinePlanResult.code} - ${baselinePlanResult.message}`
    );
  }
  const templatePlan = baselinePlanResult.plan;

  // 1. instrumentReactSource (all 5 components)
  const instrumentReactSourceMetrics = await measureAsync(
    () => {
      let totalCount = 0;
      for (const relPath of COMPONENT_RELATIVE_PATHS) {
        const result = instrumentReactSource(componentFiles[relPath], {
          file: relPath,
        });
        totalCount += result.instrumentedCount;
      }
      if (totalCount === 0) {
        throw new Error("Expected non-zero instrumented native JSX elements.");
      }
    },
    { warmupIterations, iterations }
  );

  // 2. ReactAstLocator.findCandidatesByFingerprint (relocation)
  const relocateByFingerprintMetrics = await measureAsync(
    async () => {
      const candidates = await locator.findCandidatesByFingerprint(
        heroRelPath,
        shiftedHeroSource,
        ctaButtonAnchor
      );
      if (candidates.length !== 1) {
        throw new Error(
          `Expected exactly 1 relocation candidate, received ${candidates.length}.`
        );
      }
    },
    { warmupIterations, iterations }
  );

  // 3. createEditPlan (static Tailwind class edit)
  const createEditPlanMetrics = await measureAsync(
    async (_ctx, iter) => {
      const result = await createEditPlan(
        {
          changeId: `bench-plan-${iter}`,
          anchor: ctaButtonAnchor,
          observedInstances: 1,
          staticReferrers: 1,
          payload: {
            operation: "replace_class_token",
            previousToken: "bg-indigo-600",
            nextToken: "bg-emerald-600",
          },
        },
        { fs: planFs, locator }
      );
      if (!result.ok) {
        throw new Error(
          `Benchmark createEditPlan failed: ${result.code} - ${result.message}`
        );
      }
    },
    { warmupIterations, iterations }
  );

  // 4. EditTransactionEngine.apply + OxcSyntaxValidator (in-memory FS)
  const applyWithOxcValidationMetrics = await measureAsync(
    async (ctx) => {
      const result = await ctx.engine.apply(ctx.plan);
      if (!result.ok) {
        throw new Error(
          `Benchmark EditTransactionEngine.apply failed: ${result.code} - ${result.message}`
        );
      }
    },
    {
      warmupIterations,
      iterations,
      beforeEach: (iter) => {
        const fs = new InMemoryFileSystemPort("/project", {
          [heroRelPath]: heroSource,
        });
        const journal = new InMemoryJournalStore();
        const engine = new EditTransactionEngine({
          fs,
          journal,
          syntaxValidator,
        });
        const plan = {
          ...templatePlan,
          changeId: `bench-apply-${iter}`,
        };
        return { engine, plan };
      },
    }
  );

  // 5. StaticImportGraph.indexFiles (project graph)
  const staticImportGraphIndexMetrics = await measureAsync(
    () => {
      const graph = new StaticImportGraph();
      graph.indexFiles(allSourceFiles);
      const impact = graph.getReferrers(heroRelPath);
      if (impact.count < 1) {
        throw new Error(
          `Expected at least 1 static referrer for ${heroRelPath}, got ${impact.count}.`
        );
      }
    },
    { warmupIterations, iterations }
  );

  const cpus = os.cpus();

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model ?? "unknown",
      cpuCores: cpus.length > 0 ? cpus.length : 1,
    },
    fixture: {
      root: "examples/react-vite-tw/src",
      fileCount: ALL_SOURCE_RELATIVE_PATHS.length,
      componentCount: COMPONENT_RELATIVE_PATHS.length,
      totalBytes,
      warmupIterations,
      iterations,
    },
    metrics: {
      instrumentReactSource: instrumentReactSourceMetrics,
      relocateByFingerprint: relocateByFingerprintMetrics,
      createEditPlan: createEditPlanMetrics,
      applyWithOxcValidation: applyWithOxcValidationMetrics,
      staticImportGraphIndex: staticImportGraphIndexMetrics,
    },
  };
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const report = await runPevBenchmark();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
