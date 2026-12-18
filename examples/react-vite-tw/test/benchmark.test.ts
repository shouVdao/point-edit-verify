import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

interface PercentileMetrics {
  iterations: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

interface BenchmarkReport {
  schemaVersion: number;
  generatedAt: string;
  environment: {
    platform: string;
    arch: string;
    nodeVersion: string;
    cpuModel: string;
    cpuCores: number;
  };
  fixture: {
    root: string;
    fileCount: number;
    componentCount: number;
    totalBytes: number;
    warmupIterations: number;
    iterations: number;
  };
  metrics: {
    instrumentReactSource: PercentileMetrics;
    relocateByFingerprint: PercentileMetrics;
    createEditPlan: PercentileMetrics;
    applyWithOxcValidation: PercentileMetrics;
    staticImportGraphIndex: PercentileMetrics;
  };
}

function expectValidPercentiles(metric: PercentileMetrics, expectedIterations: number): void {
  expect(metric.iterations).toBe(expectedIterations);
  expect(Number.isFinite(metric.minMs)).toBe(true);
  expect(Number.isFinite(metric.p50Ms)).toBe(true);
  expect(Number.isFinite(metric.p95Ms)).toBe(true);
  expect(Number.isFinite(metric.p99Ms)).toBe(true);
  expect(Number.isFinite(metric.maxMs)).toBe(true);
  expect(Number.isFinite(metric.meanMs)).toBe(true);
  expect(metric.minMs).toBeGreaterThanOrEqual(0);
  expect(metric.p50Ms).toBeGreaterThanOrEqual(metric.minMs);
  expect(metric.p95Ms).toBeGreaterThanOrEqual(metric.p50Ms);
  expect(metric.p99Ms).toBeGreaterThanOrEqual(metric.p95Ms);
  expect(metric.maxMs).toBeGreaterThanOrEqual(metric.p99Ms);
}

describe("Point. Edit. Verify. performance benchmark suite (scripts/benchmark.mjs)", () => {
  it("runs scripts/benchmark.mjs via Node and outputs valid environment, fixture, and p50/p95/p99 metrics", async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const exampleRoot = path.resolve(testDir, "..");
    const scriptPath = path.join(exampleRoot, "scripts", "benchmark.mjs");

    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath], {
      cwd: exampleRoot,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });

    expect(stderr.trim()).toBe("");
    const report = JSON.parse(stdout) as BenchmarkReport;

    expect(report.schemaVersion).toBe(1);
    expect(typeof report.generatedAt).toBe("string");

    // Environment metadata
    expect(report.environment.platform).toBe(process.platform);
    expect(report.environment.arch).toBe(process.arch);
    expect(report.environment.nodeVersion).toBe(process.version);
    expect(report.environment.cpuModel.length).toBeGreaterThan(0);
    expect(report.environment.cpuCores).toBeGreaterThanOrEqual(1);

    // Fixture metadata
    expect(report.fixture.fileCount).toBe(7);
    expect(report.fixture.componentCount).toBe(5);
    expect(report.fixture.totalBytes).toBeGreaterThan(1000);
    expect(report.fixture.warmupIterations).toBe(5);
    expect(report.fixture.iterations).toBe(50);

    // Percentile metrics for all 5 pipelines
    expectValidPercentiles(report.metrics.instrumentReactSource, 50);
    expectValidPercentiles(report.metrics.relocateByFingerprint, 50);
    expectValidPercentiles(report.metrics.createEditPlan, 50);
    expectValidPercentiles(report.metrics.applyWithOxcValidation, 50);
    expectValidPercentiles(report.metrics.staticImportGraphIndex, 50);
  });
});
