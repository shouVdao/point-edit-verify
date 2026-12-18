import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "@pev/core";
import { PevDaemon } from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe("M1.1-3 daemon pass-through: raw vitestJson reportMetadata reaches evaluation", () => {
  it("turns a suite-initialization crash with empty assertionResults into external_tests='failed' and overallVerdict='failed'", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pev-p0-2-daemon-"));
    tempDirs.push(root);
    const sourceFile = path.join(root, "checkout-service.ts");
    await writeFile(
      sourceFile,
      "export const pay = () => true;\n",
      "utf8"
    );
    const serviceHash = sha256(await readFile(sourceFile, "utf8"));

    const daemon = new PevDaemon({
      projectRoot: root,
      modes: { contractAndTestEvidence: true },
    });
    const crashFixture = {
      success: false,
      numTotalTestSuites: 1,
      numPassedTestSuites: 0,
      numFailedTestSuites: 1,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [
        {
          name: path.join(root, "test", "payment-idempotency.test.ts"),
          status: "failed",
          message: "Error: Failed to resolve import './missing-module.js'",
          assertionResults: [],
        },
      ],
    };

    const result = await daemon.ingestCheckReport({
      changeId: "chg-p0-2-daemon-crash",
      source: "vitest_json",
      worktreeRoot: root,
      fileHashes: { "checkout-service.ts": serviceHash },
      reportedAt: new Date().toISOString(),
      vitestJson: JSON.stringify(crashFixture),
    });

    expect(result.ingested.attributionStatus).toBe("verified_match");
    expect(result.ingested.reportMetadata?.numFailedTestSuites).toBe(1);
    expect(
      result.ingested.reportMetadata?.suiteErrors[0]?.suiteFile
    ).toBe("test/payment-idempotency.test.ts");
    const dims = result.verification.summaryDimensions?.dimensions ?? [];
    expect(
      dims.find((d) => d.dimension === "external_tests")?.state
    ).toBe("failed");
    expect(result.verification.summaryDimensions?.overallVerdict).toBe(
      "failed"
    );
  });
});
