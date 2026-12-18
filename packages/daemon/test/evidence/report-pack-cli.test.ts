import {
  mkdir,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseCliArgs,
  runCli,
} from "../../src/index.js";
import {
  createM1TestHarness,
  makeVitestJson,
  seedCheckoutRepo,
} from "../fixtures/m1-checkout-harness.js";

const { makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

describe("v0.3 M1: Atomic Evidence Packer (pev report pack), Path/mtime Anti-Forgery, and Session-Scoped Baselines", () => {
  it("CLI pev report pack: parses flags, packs --report-file and --stdin atomically, catches mid-run & stale-mtime mutations, and blocks protected output paths", async () => {
    const root = await makeTempDir("pev-m1-cli-pack-");
    await seedCheckoutRepo(root);

    // 1. CLI argument parsing checks
    const parsed = parseCliArgs([
      "report",
      "pack",
      "--root",
      root,
      "--report-file",
      ".pev/reports/vitest.json",
      "--files",
      "server/checkout-service.ts,contracts/checkout.openapi.json",
      "--contract-file",
      "contracts/checkout.openapi.json",
      "--out",
      ".pev/reports/bundle.json",
    ]);
    expect(parsed.command).toBe("report");
    expect(parsed.reportPack?.subcommand).toBe("pack");
    expect(parsed.reportPack?.reportFile).toBe(".pev/reports/vitest.json");
    expect(parsed.reportPack?.files).toEqual([
      "server/checkout-service.ts",
      "contracts/checkout.openapi.json",
    ]);
    expect(parsed.reportPack?.outFile).toBe(".pev/reports/bundle.json");

    expect(() =>
      parseCliArgs(["report", "pack", "--stdin", "--report-file", "x.json"])
    ).toThrow(/not both/i);
    expect(() => parseCliArgs(["report", "pack"])).toThrow(/requires/i);
    expect(() => parseCliArgs(["report", "unknown"])).toThrow(/Unknown report subcommand/i);

    // 2. Real CLI execution via --report-file -> writes .pev/reports/bundle.json
    // Anchor file mtimes 3s in the past so fileMtime < reportStartMs < reportedAt (now)
    const pastSec = (Date.now() - 3_000) / 1000;
    await utimes(path.join(root, "server", "checkout-service.ts"), pastSec, pastSec);
    await utimes(path.join(root, "contracts", "checkout.openapi.json"), pastSec, pastSec);
    const reportStartMs = Date.now() - 500;
    await mkdir(path.join(root, ".pev", "reports"), { recursive: true });
    await writeFile(
      path.join(root, ".pev", "reports", "vitest.json"),
      JSON.stringify(makeVitestJson(root, reportStartMs, true)),
      "utf8"
    );

    const outBuf: string[] = [];
    const errBuf: string[] = [];
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("data", (c) => outBuf.push(String(c)));
    stderr.on("data", (c) => errBuf.push(String(c)));

    const code = await runCli(
      [
        "report",
        "pack",
        "--root",
        root,
        "--report-file",
        ".pev/reports/vitest.json",
        "--files",
        "server/checkout-service.ts,contracts/checkout.openapi.json",
        "--contract-file",
        "contracts/checkout.openapi.json",
        "--out",
        ".pev/reports/bundle.json",
      ],
      root,
      { stdout, stderr }
    );
    expect(code).toBe(0);
    expect(errBuf.join("")).toBe("");
    const cliSummary = JSON.parse(outBuf.join("")) as {
      ok: boolean;
      evidenceBundleFile: string;
      fileCount: number;
      bundleDigest: string;
    };
    expect(cliSummary.ok).toBe(true);
    expect(cliSummary.evidenceBundleFile).toBe(".pev/reports/bundle.json");
    expect(cliSummary.fileCount).toBe(2);
    expect(cliSummary.bundleDigest).toMatch(/^[a-f0-9]{64}$/);

    // 3. --stdin piped mode: detects mid-run file modification atomically!
    const pipeIn = new PassThrough();
    const pipeOut = new PassThrough();
    const pipeErr = new PassThrough();
    const pipeErrChunks: string[] = [];
    pipeErr.on("data", (c) => pipeErrChunks.push(String(c)));

    const packPromise = runCli(
      [
        "report",
        "pack",
        "--root",
        root,
        "--stdin",
        "--files",
        "server/checkout-service.ts",
      ],
      root,
      { stdin: pipeIn, stdout: pipeOut, stderr: pipeErr }
    );

    // Wait briefly so pack has captured preRunFileHashes before mutating the file mid-stream
    await new Promise((r) => setTimeout(r, 40));
    await writeFile(
      path.join(root, "server", "checkout-service.ts"),
      'export function payOrder() { return { status: "MODIFIED_MID_RUN" }; }\n',
      "utf8"
    );
    pipeIn.end(JSON.stringify(makeVitestJson(root, Date.now() + 1000, true)));
    const midRunExit = await packPromise;
    expect(midRunExit).toBe(1);
    expect(pipeErrChunks.join("")).toContain("MID_RUN_FILE_MODIFIED");

    // 4. Stale report pack refusal: file was modified AFTER old vitest startTime -> exit 1
    const staleErr = new PassThrough();
    const staleErrChunks: string[] = [];
    staleErr.on("data", (c) => staleErrChunks.push(String(c)));
    const oldStart = Math.floor(Date.now()) - 10_000;
    await writeFile(
      path.join(root, ".pev", "reports", "old-vitest.json"),
      JSON.stringify(makeVitestJson(root, oldStart, true)),
      "utf8"
    );
    const staleExit = await runCli(
      [
        "report",
        "pack",
        "--root",
        root,
        "--report-file",
        ".pev/reports/old-vitest.json",
        "--files",
        "server/checkout-service.ts",
      ],
      root,
      { stdout: new PassThrough(), stderr: staleErr }
    );
    expect(staleExit).toBe(1);
    expect(staleErrChunks.join("")).toContain("STALE_REPORT_TIMESTAMP");

    // 5. Blocks --out targeting protected internal metadata or escaping projectRoot
    const freshPastSec = (Date.now() - 3_000) / 1000;
    await utimes(
      path.join(root, "server", "checkout-service.ts"),
      freshPastSec,
      freshPastSec
    );
    for (const badOut of [
      ".pev/daemon.json",
      ".pev/journal/entries.json",
      ".git/HEAD",
      "../escape-bundle.json",
    ]) {
      const badErr = new PassThrough();
      const badErrChunks: string[] = [];
      badErr.on("data", (c) => badErrChunks.push(String(c)));
      const freshNow = Date.now() - 500;
      await writeFile(
        path.join(root, ".pev", "reports", "fresh-vitest.json"),
        JSON.stringify(makeVitestJson(root, freshNow, true)),
        "utf8"
      );
      const badExit = await runCli(
        [
          "report",
          "pack",
          "--root",
          root,
          "--report-file",
          ".pev/reports/fresh-vitest.json",
          "--files",
          "server/checkout-service.ts",
          "--out",
          badOut,
        ],
        root,
        { stdout: new PassThrough(), stderr: badErr }
      );
      expect(badExit).toBe(1);
      expect(badErrChunks.join("")).toMatch(/protected|forbidden|escapes/i);
    }
  });
});
