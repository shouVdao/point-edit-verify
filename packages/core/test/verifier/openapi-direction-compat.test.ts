import { describe, expect, it } from "vitest";
import {
  evaluateOpenApiContractDiff,
} from "../../src/index.js";
import { makeSpec } from "./fixtures/openapi-fixtures.js";

describe("M1.1-4: Direction-Sensitive OpenAPI 3.x Compatibility & Unchecked Boundary Declarations (P0-3)", () => {
  it("P0-3 regression: flags required 2xx response property becoming optional (removed from required) as Breaking, while allowing request required->optional", () => {
    const before = makeSpec({
      reqBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["idempotencyKey", "legacyToken"],
              properties: {
                idempotencyKey: { type: "string" },
                legacyToken: { type: "string" },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["paymentId", "remainingStock"],
        properties: {
          paymentId: { type: "string" },
          remainingStock: { type: "integer" },
        },
      },
    });

    // Response required -> optional (property still exists in properties!) MUST FAIL (P0-3)
    const afterRespOptional = makeSpec({
      reqBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["idempotencyKey", "legacyToken"],
              properties: {
                idempotencyKey: { type: "string" },
                legacyToken: { type: "string" },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["paymentId"],
        properties: {
          paymentId: { type: "string" },
          remainingStock: { type: "integer" },
        },
      },
    });

    const respRes = evaluateOpenApiContractDiff(
      before,
      afterRespOptional,
      "contracts/checkout.openapi.json"
    );
    expect(respRes.status).toBe("failed");
    expect(respRes.coverageStatus).toBe("full");
    expect(
      respRes.breakingChanges?.some(
        (b) => b.includes("remainingStock") && b.includes("optional")
      )
    ).toBe(true);

    // Request required -> optional (contravariant relaxation) MUST PASS!
    const afterReqRelaxed = makeSpec({
      reqBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["idempotencyKey"],
              properties: {
                idempotencyKey: { type: "string" },
                legacyToken: { type: "string" },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["paymentId", "remainingStock"],
        properties: {
          paymentId: { type: "string" },
          remainingStock: { type: "integer" },
        },
      },
    });
    const reqRelaxedRes = evaluateOpenApiContractDiff(
      before,
      afterReqRelaxed,
      "contracts/checkout.openapi.json"
    );
    expect(reqRelaxedRes.status).toBe("passed");
    expect(reqRelaxedRes.coverageStatus).toBe("full");
  });

  it("enforces contravariant request vs covariant response rules for nullability, numeric subtyping, enums, and ranges", () => {
    const before = makeSpec({
      reqParams: [
        {
          name: "region",
          in: "query",
          required: false,
          schema: { type: "string", enum: ["US", "EU"] },
        },
      ],
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                qty: { type: "integer", minimum: 1, maximum: 100 },
                note: { type: "string", nullable: true, maxLength: 200 },
                currency: { type: "string", enum: ["USD", "EUR"] },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["paymentId", "status", "total"],
        properties: {
          paymentId: { type: "string", nullable: false },
          status: { type: "string", enum: ["paid", "failed"] },
          total: { type: "number", minimum: 0 },
        },
      },
    });

    // Compatible directional evolution:
    // - Request: integer->number, add enum value, widen maxLength, keep nullable
    // - Response: number->integer, remove enum value, narrow minimum (0->1)
    const compatAfter = makeSpec({
      reqParams: [
        {
          name: "region",
          in: "query",
          required: false,
          schema: { type: "string", enum: ["US", "EU", "APAC"] },
        },
      ],
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                qty: { type: "number", minimum: 0, maximum: 500 },
                note: { type: "string", nullable: true, maxLength: 500 },
                currency: { type: "string", enum: ["USD", "EUR", "GBP"] },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["paymentId", "status", "total"],
        properties: {
          paymentId: { type: "string", nullable: false },
          status: { type: "string", enum: ["paid"] },
          total: { type: "integer", minimum: 1 },
        },
      },
    });
    const compatRes = evaluateOpenApiContractDiff(
      before,
      compatAfter,
      "contracts/checkout.openapi.json"
    );
    expect(compatRes.status).toBe("passed");
    expect(compatRes.coverageStatus).toBe("full");

    // Breaking directional violations:
    // - Request: remove enum value "EU" on query param, drop nullable on note, narrow maxLength 200->50, remove "EUR"
    // - Response: make paymentId nullable:true, add unknown enum "pending", widen minimum 0->-10
    const breakingAfter = makeSpec({
      reqParams: [
        {
          name: "region",
          in: "query",
          required: false,
          schema: { type: "string", enum: ["US"] },
        },
      ],
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                qty: { type: "integer", minimum: 5, maximum: 100 },
                note: { type: "string", nullable: false, maxLength: 50 },
                currency: { type: "string", enum: ["USD"] },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["paymentId", "status", "total"],
        properties: {
          paymentId: { type: "string", nullable: true },
          status: { type: "string", enum: ["paid", "failed", "pending"] },
          total: { type: "number", minimum: -10 },
        },
      },
    });
    const breakingRes = evaluateOpenApiContractDiff(
      before,
      breakingAfter,
      "contracts/checkout.openapi.json"
    );
    expect(breakingRes.status).toBe("failed");
    expect(breakingRes.breakingChanges?.length).toBeGreaterThanOrEqual(7);
    expect(breakingRes.breakingChanges?.some((b) => b.includes("nullable"))).toBe(
      true
    );
    expect(breakingRes.breakingChanges?.some((b) => b.includes("enum"))).toBe(
      true
    );
    expect(
      breakingRes.breakingChanges?.some((b) => b.includes("maxLength"))
    ).toBe(true);
  });

  it("recursively checks nested objects, array items, and $ref component targets without missing breaking changes", () => {
    const before = makeSpec({
      resp200Schema: { $ref: "#/components/schemas/PayResult" },
      components: {
        schemas: {
          PayResult: {
            type: "object",
            required: ["receipt", "items"],
            properties: {
              receipt: {
                type: "object",
                required: ["receiptId", "issuedAt"],
                properties: {
                  receiptId: { type: "string" },
                  issuedAt: { type: "string" },
                },
              },
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["sku", "qty"],
                  properties: {
                    sku: { type: "string" },
                    qty: { type: "integer" },
                  },
                },
              },
            },
          },
        },
      },
    });

    // Same $ref string, but component schema changed: nested receipt.issuedAt became optional + items[].qty changed integer->string
    const after = makeSpec({
      resp200Schema: { $ref: "#/components/schemas/PayResult" },
      components: {
        schemas: {
          PayResult: {
            type: "object",
            required: ["receipt", "items"],
            properties: {
              receipt: {
                type: "object",
                required: ["receiptId"],
                properties: {
                  receiptId: { type: "string" },
                  issuedAt: { type: "string" },
                },
              },
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["sku", "qty"],
                  properties: {
                    sku: { type: "string" },
                    qty: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    });

    const diff = evaluateOpenApiContractDiff(
      before,
      after,
      "contracts/checkout.openapi.json"
    );
    expect(diff.status).toBe("failed");
    expect(
      diff.breakingChanges?.some((b) => b.includes("receipt.issuedAt"))
    ).toBe(true);
    expect(diff.breakingChanges?.some((b) => b.includes("items[].qty"))).toBe(
      true
    );
  });
});
