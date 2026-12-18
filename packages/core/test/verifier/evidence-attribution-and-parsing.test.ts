import { describe, expect, it } from "vitest";
import type {
  VerifiableInvariantRef,
} from "@pev/protocol";
import {
  InMemoryFileSystemPort,
  evaluateOpenApiContractDiff,
  ingestExternalCheckReport,
  parseVitestJsonReport,
  sha256,
} from "../../src/index.js";

describe("Read-Only External Test & OpenAPI Contract Evidence Ingestion", () => {
  const sampleInvariant: VerifiableInvariantRef = {
    id: "inventory-deduct-once",
    description: "Same order can only deduct inventory once",
    severity: "critical",
    verification: {
      type: "test_id",
      testId: "payment.idempotency.deduct-once",
      testFile: "test/payment-idempotency.test.ts",
      executableByPev: false,
    },
  };

  it("rejects stale file hashes, wrong worktreeRoot, missing fileHashes, and path traversal so old reports never pass", async () => {
    const projectRoot = "/repo/checkout-app";
    const serviceV1 = "export function pay() { return 1; }\n";
    const serviceV2 = "export function pay() { return 2; }\n";
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": serviceV1,
    });
    const hashV1 = sha256(serviceV1);

    // 1. Valid live match -> verified_match
    const ok = await ingestExternalCheckReport(
      {
        changeId: "chg-1",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": hashV1 },
          reportedAt: "2026-12-18T00:00:00.000Z",
        },
        tests: [
          {
            testId: "payment.idempotency.deduct-once",
            name: "deducts inventory once",
            status: "passed",
            file: "test/payment-idempotency.test.ts",
          },
        ],
      },
      {
        projectRoot,
        fs,
        expectedWatchedFiles: ["server/checkout-service.ts"],
      }
    );
    expect(ok.attributionStatus).toBe("verified_match");
    expect(ok.matchedFiles).toEqual(["server/checkout-service.ts"]);

    // 2. Modify file on disk -> re-ingesting v1 report MUST be stale_file_hash!
    await fs.writeFileAtomic("server/checkout-service.ts", serviceV2);
    const stale = await ingestExternalCheckReport(
      {
        changeId: "chg-1",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": hashV1 },
          reportedAt: "2026-12-18T00:00:00.000Z",
        },
        tests: [
          {
            testId: "payment.idempotency.deduct-once",
            name: "deducts inventory once",
            status: "passed",
          },
        ],
      },
      { projectRoot, fs }
    );
    expect(stale.attributionStatus).toBe("stale_file_hash");
    expect(stale.mismatchedFiles).toEqual(["server/checkout-service.ts"]);

    // 3. Worktree mismatch -> worktree_mismatch
    const wrongWorktree = await ingestExternalCheckReport(
      {
        changeId: "chg-1",
        provenance: {
          source: "vitest_json",
          worktreeRoot: "/repo/other-worktree",
          fileHashes: { "server/checkout-service.ts": sha256(serviceV2) },
          reportedAt: "2026-12-18T00:00:00.000Z",
        },
        tests: [],
      },
      { projectRoot, fs }
    );
    expect(wrongWorktree.attributionStatus).toBe("worktree_mismatch");

    // 4. Empty fileHashes -> missing_version_binding
    const noHashes = await ingestExternalCheckReport(
      {
        changeId: "chg-1",
        provenance: {
          source: "structured_report",
          worktreeRoot: projectRoot,
          fileHashes: {},
          reportedAt: "2026-12-18T00:00:00.000Z",
        },
      },
      { projectRoot, fs }
    );
    expect(noHashes.attributionStatus).toBe("missing_version_binding");

    // 5. Path traversal or bad hash -> malformed
    const traversal = await ingestExternalCheckReport(
      {
        changeId: "chg-1",
        provenance: {
          source: "structured_report",
          worktreeRoot: projectRoot,
          fileHashes: { "../etc/passwd": sha256("x") },
          reportedAt: "2026-12-18T00:00:00.000Z",
        },
      },
      { projectRoot, fs }
    );
    expect(traversal.attributionStatus).toBe("malformed");
  });

  it("parses Vitest JSON output and detects OpenAPI 3.0 breaking changes deterministically", () => {
    const vitestRaw = JSON.stringify({
      success: false,
      testResults: [
        {
          name: "/repo/checkout-app/test/payment-idempotency.test.ts",
          assertionResults: [
            {
              fullName: "payment.idempotency.deduct-once rejects duplicate deduction",
              title: "rejects duplicate deduction",
              status: "failed",
              failureMessages: ["Expected remainingStock 9, received 8"],
            },
          ],
        },
      ],
    });

    const parsed = parseVitestJsonReport(vitestRaw, {
      projectRoot: "/repo/checkout-app",
      invariants: [sampleInvariant],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.tests).toHaveLength(1);
      expect(parsed.tests[0]?.status).toBe("failed");
      expect(parsed.tests[0]?.invariantIds).toEqual(["inventory-deduct-once"]);
    }

    const malformed = parseVitestJsonReport("{bad-json", {
      projectRoot: "/repo/checkout-app",
    });
    expect(malformed.ok).toBe(false);

    const beforeSpec = JSON.stringify({
      openapi: "3.0.3",
      paths: {
        "/api/orders/{orderId}/pay": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["idempotencyKey"],
                    properties: {
                      idempotencyKey: { type: "string" },
                      amount: { type: "number" },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["paymentId", "remainingStock"],
                      properties: {
                        paymentId: { type: "string" },
                        remainingStock: { type: "integer" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    // Backward-compatible optional field addition -> passed
    const compatAfter = JSON.stringify({
      openapi: "3.0.3",
      paths: {
        "/api/orders/{orderId}/pay": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["idempotencyKey"],
                    properties: {
                      idempotencyKey: { type: "string" },
                      amount: { type: "number" },
                      note: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["paymentId", "remainingStock"],
                      properties: {
                        paymentId: { type: "string" },
                        remainingStock: { type: "integer" },
                        replayed: { type: "boolean" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(
      evaluateOpenApiContractDiff(beforeSpec, compatAfter, "contracts/checkout.openapi.json").status
    ).toBe("passed");

    // Breaking change: removed required response field + added required request field + type mismatch
    const breakingAfter = JSON.stringify({
      openapi: "3.0.3",
      paths: {
        "/api/orders/{orderId}/pay": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["idempotencyKey", "currency"],
                    properties: {
                      idempotencyKey: { type: "string" },
                      amount: { type: "string" },
                      currency: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["paymentId"],
                      properties: {
                        paymentId: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const breakingDiff = evaluateOpenApiContractDiff(
      beforeSpec,
      breakingAfter,
      "contracts/checkout.openapi.json"
    );
    expect(breakingDiff.status).toBe("failed");
    expect(breakingDiff.breakingChanges?.length).toBe(3);
  });
});
