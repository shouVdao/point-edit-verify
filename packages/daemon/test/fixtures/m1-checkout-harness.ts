import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { sha256 } from "@pev/core";
import type {
  ExternalVerificationSession,
  RuntimeBaseline,
  VerificationEvidence,
} from "@pev/protocol";
import {
  PevDaemon,
} from "../../src/index.js";

export interface M1TestHarness {
  activeDaemons: PevDaemon[];
  makeTempDir: (prefix: string) => Promise<string>;
  cleanup: () => Promise<void>;
}

export function createM1TestHarness(): M1TestHarness {
  const tempDirs: string[] = [];
  const activeDaemons: PevDaemon[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function cleanup(): Promise<void> {
    while (activeDaemons.length > 0) {
      await activeDaemons.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 80,
      });
    }
  }

  return { activeDaemons, makeTempDir, cleanup };
}

export function parseToolPayload<T>(rpcResponse: { result?: unknown; error?: unknown }): T {
  expect(rpcResponse.error).toBeUndefined();
  const res = rpcResponse.result as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  expect(res.isError).not.toBe(true);
  return JSON.parse(res.content[0]!.text) as T;
}

/**
 * Completes the v0.3 M1.2-6 browser-handshake precondition for daemon tests that
 * focus on later observation/evaluation behavior. Real-browser acceptance uses
 * the authenticated HTTP route and never calls this helper.
 */
export function captureTestBrowserBaseline(
  daemon: PevDaemon,
  session: Pick<
    ExternalVerificationSession,
    "verificationId" | "watchedFiles" | "tabId"
  >,
  overrides: Partial<RuntimeBaseline> = {}
): VerificationEvidence {
  return daemon.captureVerificationBaseline({
    changeId: session.verificationId,
    tabId: session.tabId ?? "tab-fe",
    documentId: "doc-fe",
    pageGeneration: 1,
    capturedAt: new Date().toISOString(),
    expectedFiles: [...session.watchedFiles],
    viewport: { width: 1280, height: 800 },
    existingFingerprints: [],
    ...overrides,
  });
}

export function readTestFileHashes(
  root: string,
  relativeFiles: readonly string[]
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of relativeFiles) {
    const normalized = rel.replaceAll("\\", "/").replace(/^\/+/, "");
    out[normalized] = sha256(
      readFileSync(path.join(root, ...normalized.split("/")), "utf8")
    );
  }
  return out;
}

export async function seedCheckoutRepo(root: string): Promise<void> {
  await mkdir(path.join(root, ".agent", "skill"), { recursive: true });
  await mkdir(path.join(root, "contracts"), { recursive: true });
  await mkdir(path.join(root, "server"), { recursive: true });
  await mkdir(path.join(root, "src", "features", "checkout"), { recursive: true });

  await writeFile(
    path.join(root, "server", "checkout-service.ts"),
    'export function payOrder() { return { status: "PAID" }; }\n',
    "utf8"
  );
  await writeFile(
    path.join(root, "src", "features", "checkout", "PayButton.tsx"),
    'export function PayButton() { return <button className="px-4 py-2">Pay</button>; }\n',
    "utf8"
  );
  await writeFile(
    path.join(root, "contracts", "checkout.openapi.json"),
    JSON.stringify(
      {
        openapi: "3.0.3",
        info: { title: "Checkout", version: "1.0.0" },
        paths: {
          "/api/orders/{orderId}/pay": {
            post: {
              responses: {
                "200": {
                  description: "OK",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: ["paymentId", "remainingStock", "replayed"],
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
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    path.join(root, ".agent", "skill", "checkout.md"),
    "# Checkout Payment\nInvariant: deduct stock at most once.\n",
    "utf8"
  );
  await writeFile(
    path.join(root, ".agent", "skill", "feature-map.json"),
    JSON.stringify(
      {
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "checkout-payment",
            source: "declared",
            invariantFiles: [
              "server/checkout-service.ts",
              "contracts/checkout.openapi.json",
            ],
            files: ["src/features/checkout/PayButton.tsx"],
            invariants: [
              {
                id: "inventory-deduct-once",
                description: "Deduct inventory at most once per order",
                severity: "critical",
                verification: {
                  type: "test_id",
                  testId: "payment.idempotency.deduct-once",
                  testFile: "test/payment-idempotency.test.ts",
                  executableByPev: false,
                },
              },
            ],
            skills: [".agent/skill/checkout.md"],
          },
        ],
      },
      null,
      2
    ),
    "utf8"
  );
}

export function makeVitestJson(root: string, startTimeMs: number, passed = true) {
  return {
    success: passed,
    startTime: startTimeMs,
    testResults: [
      {
        name: path.join(root, "test", "payment-idempotency.test.ts"),
        startTime: startTimeMs + 20,
        endTime: startTimeMs + 120,
        assertionResults: [
          {
            fullName:
              "Checkout payment.idempotency.deduct-once: deducts inventory once",
            title: "payment.idempotency.deduct-once",
            status: passed ? "passed" : "failed",
            failureMessages: passed ? [] : ["Duplicate stock deduction"],
          },
        ],
      },
    ],
  };
}
