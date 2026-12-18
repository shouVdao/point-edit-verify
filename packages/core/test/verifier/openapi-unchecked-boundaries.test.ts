import { describe, expect, it } from "vitest";
import {
  InMemoryFileSystemPort,
  evaluateExternalEvidenceDimensions,
  evaluateOpenApiContractDiff,
  ingestExternalCheckReport,
  sha256,
} from "../../src/index.js";
import { makeSpec } from "./fixtures/openapi-fixtures.js";

describe("M1.1-4: Direction-Sensitive OpenAPI 3.x Compatibility & Unchecked Boundary Declarations (P0-3)", () => {
  it("honestly declares uncheckedAreas and returns inconclusive (NEVER passed) when changes touch oneOf/anyOf/allOf, deep nesting > depth 4, or unsupported constraints", async () => {
    // 1. Change touching oneOf -> inconclusive + coverageStatus="partial"
    const beforeOneOf = makeSpec({
      resp200Schema: {
        type: "object",
        required: ["paymentId", "method"],
        properties: {
          paymentId: { type: "string" },
          method: {
            oneOf: [
              { type: "object", properties: { cardLast4: { type: "string" } } },
            ],
          },
        },
      },
    });
    const afterOneOf = makeSpec({
      resp200Schema: {
        type: "object",
        required: ["paymentId", "method"],
        properties: {
          paymentId: { type: "string" },
          method: {
            oneOf: [
              { type: "object", properties: { cardLast4: { type: "string" } } },
              { type: "object", properties: { bankCode: { type: "string" } } },
            ],
          },
        },
      },
    });
    const oneOfDiff = evaluateOpenApiContractDiff(
      beforeOneOf,
      afterOneOf,
      "contracts/checkout.openapi.json"
    );
    expect(oneOfDiff.status).toBe("inconclusive");
    expect(oneOfDiff.coverageStatus).toBe("partial");
    expect(oneOfDiff.uncheckedAreas?.some((u) => u.includes("oneOf"))).toBe(
      true
    );

    // 2. Untouched oneOf elsewhere + compatible additive field -> still passed with coverageStatus="full"
    const afterUntouchedOneOf = makeSpec({
      resp200Schema: {
        type: "object",
        required: ["paymentId", "method"],
        properties: {
          paymentId: { type: "string" },
          traceId: { type: "string" },
          method: {
            oneOf: [
              { type: "object", properties: { cardLast4: { type: "string" } } },
            ],
          },
        },
      },
    });
    const untouchedDiff = evaluateOpenApiContractDiff(
      beforeOneOf,
      afterUntouchedOneOf,
      "contracts/checkout.openapi.json"
    );
    expect(untouchedDiff.status).toBe("passed");
    expect(untouchedDiff.coverageStatus).toBe("full");
    expect(untouchedDiff.uncheckedAreas).toBeUndefined();

    // 3. Deep nesting beyond MAX_OPENAPI_SCHEMA_DEPTH (depth > 4) -> inconclusive (not silent passed!)
    const makeDeep = (leafType: string) =>
      makeSpec({
        resp200Schema: {
          type: "object",
          properties: {
            l1: {
              type: "object",
              properties: {
                l2: {
                  type: "object",
                  properties: {
                    l3: {
                      type: "object",
                      properties: {
                        l4: {
                          type: "object",
                          properties: {
                            l5: { type: leafType },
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
      });
    const deepDiff = evaluateOpenApiContractDiff(
      makeDeep("string"),
      makeDeep("number"),
      "contracts/checkout.openapi.json"
    );
    expect(deepDiff.status).toBe("inconclusive");
    expect(deepDiff.coverageStatus).toBe("partial");
    expect(
      deepDiff.uncheckedAreas?.some((u) => u.includes("recursion depth"))
    ).toBe(true);

    // 4. Both explicit breaking change AND unchecked oneOf -> status="failed" with coverageStatus="partial"
    const afterBoth = makeSpec({
      resp200Schema: {
        type: "object",
        required: ["method"], // paymentId removed from required -> breaking!
        properties: {
          paymentId: { type: "string" },
          method: {
            oneOf: [
              { type: "object", properties: { cardLast4: { type: "string" } } },
              { type: "object", properties: { bankCode: { type: "string" } } },
            ],
          },
        },
      },
    });
    const bothDiff = evaluateOpenApiContractDiff(
      beforeOneOf,
      afterBoth,
      "contracts/checkout.openapi.json"
    );
    expect(bothDiff.status).toBe("failed");
    expect(bothDiff.coverageStatus).toBe("partial");
    expect(bothDiff.breakingChanges?.length).toBeGreaterThanOrEqual(1);
    expect(bothDiff.uncheckedAreas?.length).toBeGreaterThanOrEqual(1);

    // 5. End-to-end ingestion & dimension evaluation: inconclusive contractCheck -> api_contract="inconclusive",
    //    AND forged status="passed" with non-empty uncheckedAreas is still downgraded to "inconclusive"!
    const projectRoot = "/repo/checkout-app";
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "contracts/checkout.openapi.json": afterOneOf,
    });
    const ingestedInconclusive = await ingestExternalCheckReport(
      {
        changeId: "chg-oa-inc",
        provenance: {
          source: "openapi_diff",
          worktreeRoot: projectRoot,
          fileHashes: {
            "contracts/checkout.openapi.json": sha256(afterOneOf),
          },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        contractCheck: oneOfDiff,
      },
      { projectRoot, fs }
    );
    expect(ingestedInconclusive.attributionStatus).toBe("verified_match");
    const dims = evaluateExternalEvidenceDimensions([ingestedInconclusive]);
    expect(dims.find((d) => d.dimension === "api_contract")?.state).toBe(
      "inconclusive"
    );

    const forgedPassedWithUnchecked = await ingestExternalCheckReport(
      {
        changeId: "chg-oa-forged",
        provenance: {
          source: "openapi_diff",
          worktreeRoot: projectRoot,
          fileHashes: {
            "contracts/checkout.openapi.json": sha256(afterOneOf),
          },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        contractCheck: {
          ...oneOfDiff,
          status: "passed", // forged claim despite uncheckedAreas!
        },
      },
      { projectRoot, fs }
    );
    const forgedDims = evaluateExternalEvidenceDimensions([
      forgedPassedWithUnchecked,
    ]);
    expect(forgedDims.find((d) => d.dimension === "api_contract")?.state).toBe(
      "inconclusive"
    );
  });

  it("catches OpenAPI 3.1 null-only type shifts, removed responses block, directional array items, cyclic $ref edits, and parameter/security unchecked changes", () => {
    // 1. OpenAPI 3.1 `type: "null"` contravariant request vs covariant response
    const nullBefore = makeSpec({
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                token: { type: "string", nullable: true },
                placeholder: { type: "null" },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["maybeNote", "onlyNull"],
        properties: {
          maybeNote: { type: ["string", "null"] },
          onlyNull: { type: "null" },
        },
      },
    });
    // Compatible: request null->string|null, response string|null->null
    const nullCompat = makeSpec({
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                token: { type: ["string", "null"] },
                placeholder: { type: ["string", "null"] },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["maybeNote", "onlyNull"],
        properties: {
          maybeNote: { type: "null" },
          onlyNull: { type: "null" },
        },
      },
    });
    expect(
      evaluateOpenApiContractDiff(nullBefore, nullCompat, "contracts/null.openapi.json")
        .status
    ).toBe("passed");

    // Breaking: request string|null -> null AND response null -> string|null
    const nullBreaking = makeSpec({
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                token: { type: "null" },
                placeholder: { type: "null" },
              },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        required: ["maybeNote", "onlyNull"],
        properties: {
          maybeNote: { type: ["string", "null"] },
          onlyNull: { type: ["string", "null"] },
        },
      },
    });
    const nullBreakingRes = evaluateOpenApiContractDiff(
      nullBefore,
      nullBreaking,
      "contracts/null.openapi.json"
    );
    expect(nullBreakingRes.status).toBe("failed");
    expect(
      nullBreakingRes.breakingChanges?.some(
        (b) => b.includes("token") && b.includes('"null"')
      )
    ).toBe(true);
    expect(
      nullBreakingRes.breakingChanges?.some(
        (b) => b.includes("onlyNull") && b.includes('"null"')
      )
    ).toBe(true);

    // 2. Removing the entire `responses` block MUST fail (never silent pass!)
    const missingResponsesAfter = JSON.stringify({
      openapi: "3.0.3",
      paths: {
        "/api/orders/{orderId}/pay": {
          post: {},
        },
      },
    });
    const missingRespRes = evaluateOpenApiContractDiff(
      nullBefore,
      missingResponsesAfter,
      "contracts/missing-resp.openapi.json"
    );
    expect(missingRespRes.status).toBe("failed");
    expect(
      missingRespRes.breakingChanges?.some((b) => b.includes("removed 200 response"))
    ).toBe(true);

    // 3. Directional array `items` addition on request & removal on response -> Breaking
    const arrBefore = makeSpec({
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: { tags: { type: "array" } },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "string" } },
        },
      },
    });
    const arrBreaking = makeSpec({
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: { tags: { type: "array", items: { type: "string" } } },
            },
          },
        },
      },
      resp200Schema: {
        type: "object",
        properties: {
          ids: { type: "array" },
        },
      },
    });
    const arrRes = evaluateOpenApiContractDiff(
      arrBefore,
      arrBreaking,
      "contracts/arr.openapi.json"
    );
    expect(arrRes.status).toBe("failed");
    expect(arrRes.breakingChanges?.some((b) => b.includes("tags"))).toBe(true);
    expect(arrRes.breakingChanges?.some((b) => b.includes("ids"))).toBe(true);

    // 4. Parameter serialization / content / removed query param / security changes / schema-typed additionalProperties -> inconclusive (never silent pass!)
    const edgeBefore = makeSpec({
      reqParams: [
        {
          name: "filter",
          in: "query",
          style: "form",
          explode: true,
          schema: { type: "string" },
        },
        {
          name: "legacyFlag",
          in: "query",
          required: false,
          schema: { type: "boolean" },
        },
      ],
      reqBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: { type: "string" },
              properties: {
                extraCode: { type: "integer" },
              },
            },
          },
        },
      },
    });
    const edgeAfterObj = JSON.parse(edgeBefore) as Record<string, any>;
    edgeAfterObj.security = [{ bearerAuth: [] }];
    edgeAfterObj.paths["/api/orders/{orderId}/pay"].post.parameters = [
      {
        name: "filter",
        in: "query",
        style: "form",
        explode: false,
        schema: { type: "string" },
      },
    ];
    delete edgeAfterObj.paths["/api/orders/{orderId}/pay"].post.requestBody.content[
      "application/json"
    ].schema.properties.extraCode;
    const edgeRes = evaluateOpenApiContractDiff(
      edgeBefore,
      JSON.stringify(edgeAfterObj),
      "contracts/edge.openapi.json"
    );
    expect(edgeRes.status).toBe("inconclusive");
    expect(edgeRes.coverageStatus).toBe("partial");
    expect(edgeRes.uncheckedAreas?.some((u) => u.includes("security"))).toBe(true);
    expect(edgeRes.uncheckedAreas?.some((u) => u.includes("explode"))).toBe(true);
    expect(edgeRes.uncheckedAreas?.some((u) => u.includes("legacyFlag"))).toBe(true);
    expect(
      edgeRes.uncheckedAreas?.some((u) => u.includes("extraCode"))
    ).toBe(true);

    // 5. Cyclic $ref mutation does not infinite-loop and honestly flags uncheckedAreas / partial coverage
    const cyclicBefore = makeSpec({
      resp200Schema: { $ref: "#/components/schemas/TreeNode" },
      components: {
        schemas: {
          TreeNode: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              child: { $ref: "#/components/schemas/TreeNode" },
            },
          },
        },
      },
    });
    const cyclicAfter = makeSpec({
      resp200Schema: { $ref: "#/components/schemas/TreeNode" },
      components: {
        schemas: {
          TreeNode: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              child: { $ref: "#/components/schemas/TreeNode" },
            },
          },
        },
      },
    });
    const cyclicRes = evaluateOpenApiContractDiff(
      cyclicBefore,
      cyclicAfter,
      "contracts/cyclic.openapi.json"
    );
    expect(cyclicRes.status).toBe("inconclusive");
    expect(cyclicRes.coverageStatus).toBe("partial");
    expect(cyclicRes.uncheckedAreas?.some((u) => u.includes("cyclic $ref"))).toBe(
      true
    );
  });
});
