import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const CONTRACTS = ["checkout", "inventory", "billing", "refund", "notifications"] as const;
const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

type Json = Record<string, any>;

function loadContract(name: string): Json {
  const file = new URL(`../../contracts/${name}.openapi.json`, import.meta.url);
  return JSON.parse(readFileSync(file, "utf8")) as Json;
}

function deref(doc: Json, schema: Json): Json {
  let current: Json = schema;
  let hops = 0;
  while (current && typeof current === "object" && typeof current.$ref === "string") {
    hops += 1;
    if (hops > 20) {
      throw new Error(`$ref cycle in ${String(current.$ref)}`);
    }
    const parts = current.$ref.replace(/^#\//, "").split("/");
    let node: Json = doc;
    for (const part of parts) {
      node = node?.[part];
    }
    if (!node) {
      throw new Error(`Unresolved $ref ${current.$ref}`);
    }
    current = node;
  }
  return current;
}

function operationsOf(doc: Json): Array<{ path: string; method: string; operation: Json }> {
  const found: Array<{ path: string; method: string; operation: Json }> = [];
  for (const [path, rawPathItem] of Object.entries(doc.paths ?? {})) {
    const pathItem = rawPathItem as Json;
    for (const [method, operation] of Object.entries(pathItem)) {
      if (METHODS.has(method)) {
        found.push({ path, method, operation: operation as Json });
      }
    }
  }
  return found;
}

describe("OpenAPI contracts", () => {
  it("provides exactly five OpenAPI 3.x contracts and every operation documents 2xx and 4xx JSON schemas", () => {
    for (const name of CONTRACTS) {
      const doc = loadContract(name);
      expect(doc.openapi, `${name} openapi version`).toMatch(/^3\.[01]\.\d+$/);
      expect(typeof doc.info?.title, `${name} info.title`).toBe("string");
      expect(typeof doc.info?.version, `${name} info.version`).toBe("string");
      expect(Object.keys(doc.paths ?? {}).length, `${name} paths`).toBeGreaterThan(0);

      const operations = operationsOf(doc);
      expect(operations.length, `${name} operation count`).toBeGreaterThan(0);
      for (const { path, method, operation } of operations) {
        const where = `${name} ${method.toUpperCase()} ${path}`;
        expect(typeof operation.operationId, `${where} operationId`).toBe("string");
        expect(operation.operationId.length, `${where} operationId`).toBeGreaterThan(0);
        const codes = Object.keys(operation.responses ?? {});
        expect(codes.some((code) => /^2\d\d$/.test(code)), `${where} has 2xx`).toBe(true);
        expect(codes.some((code) => /^4\d\d$/.test(code)), `${where} has 4xx`).toBe(true);
        for (const [status, rawResponse] of Object.entries(operation.responses ?? {})) {
          const response = rawResponse as Json;
          expect(typeof response.description, `${where} ${status} description`).toBe("string");
          const schema = response?.content?.["application/json"]?.schema;
          expect(schema, `${where} ${status} has application/json schema`).toBeDefined();
          expect(deref(doc, schema as Json), `${where} ${status} schema is an object`).toBeTruthy();
        }
        if (operation.requestBody !== undefined) {
          const schema = operation.requestBody?.content?.["application/json"]?.schema;
          expect(schema, `${where} requestBody schema`).toBeDefined();
          expect(deref(doc, schema as Json)).toBeTruthy();
        }
        for (const match of path.matchAll(/\{([^}]+)\}/g)) {
          const parameterName = match[1];
          const declared = (operation.parameters ?? []).find(
            (parameter: Json) => parameter.in === "path" && parameter.name === parameterName
          );
          expect(declared, `${where} declares path parameter ${parameterName}`).toBeDefined();
          expect(declared.required, `${where} path parameter ${parameterName} required`).toBe(true);
        }
      }
    }
  });

  it("keeps the checkout pay response backwards compatible: existing fields stay required and status codes stay available", () => {
    const doc = loadContract("checkout");
    expect(doc.paths["/api/orders"]?.get?.operationId).toBe("listOrders");
    expect(doc.paths["/api/orders"]?.post?.operationId).toBe("createOrder");
    expect(doc.paths["/api/orders/{orderId}"]?.get?.operationId).toBe("getOrder");
    expect(doc.paths["/api/orders/{orderId}/pay"]?.post?.operationId).toBe("payOrder");

    const pay = doc.paths["/api/orders/{orderId}/pay"].post as Json;
    expect(Object.keys(pay.responses)).toEqual(
      expect.arrayContaining(["200", "400", "404", "409"])
    );
    expect(pay.requestBody.required).toBe(true);
    const responseSchema = deref(doc, pay.responses["200"].content["application/json"].schema) as Json;
    expect(responseSchema.type).toBe("object");
    expect(responseSchema.required).toEqual(
      expect.arrayContaining([
        "paymentId",
        "orderId",
        "status",
        "amountCents",
        "remainingStock",
        "stockBySku",
        "replayed",
      ])
    );
    for (const field of [
      "paymentId",
      "orderId",
      "status",
      "amountCents",
      "remainingStock",
      "stockBySku",
      "replayed",
    ]) {
      expect(Object.keys(responseSchema.properties)).toContain(field);
    }
    expect(responseSchema.properties.status.enum).toEqual(["PAID"]);
    const requestSchema = deref(doc, pay.requestBody.content["application/json"].schema) as Json;
    expect(requestSchema.required).toContain("idempotencyKey");
  });

  it("keeps billing fee fields required on both the invoice and each invoice line", () => {
    const doc = loadContract("billing");
    const invoice = deref(doc, doc.components.schemas.Invoice) as Json;
    expect(invoice.required).toEqual(
      expect.arrayContaining([
        "invoiceId",
        "orderId",
        "customerName",
        "currency",
        "lines",
        "subtotalCents",
        "feeCents",
        "totalCents",
        "status",
        "issuedAt",
      ])
    );
    const line = deref(doc, doc.components.schemas.InvoiceLine) as Json;
    expect(line.required).toEqual(
      expect.arrayContaining([
        "sku",
        "description",
        "quantity",
        "unitPriceCents",
        "amountCents",
        "feeRateBps",
        "feeCents",
      ])
    );
    const issue = doc.paths["/api/invoices"].post as Json;
    expect(Object.keys(issue.responses)).toEqual(
      expect.arrayContaining(["200", "201", "400", "404"])
    );
    const issueResponse = deref(doc, issue.responses["201"].content["application/json"].schema) as Json;
    expect(issueResponse.required).toEqual(expect.arrayContaining(["invoice", "replayed"]));
    const lineFee = deref(doc, line.properties.feeCents) as Json;
    expect(lineFee.type).toBe("integer");
  });

  it("shares an error envelope across 4xx responses and uses unique operation ids", () => {
    const operationIds = new Set<string>();
    for (const name of CONTRACTS) {
      const doc = loadContract(name);
      for (const { path, method, operation } of operationsOf(doc)) {
        expect(operationIds.has(operation.operationId), `${name} ${operation.operationId} unique`).toBe(false);
        operationIds.add(operation.operationId);
        for (const [status, rawResponse] of Object.entries(operation.responses ?? {})) {
          if (!/^4\d\d$/.test(status)) {
            continue;
          }
          const response = rawResponse as Json;
          const schema = deref(doc, response.content["application/json"].schema) as Json;
          expect(schema.type, `${name} ${method} ${path} ${status} error schema type`).toBe("object");
          expect(schema.required, `${name} ${method} ${path} ${status} error required`).toEqual(
            expect.arrayContaining(["code", "message"])
          );
        }
      }
    }
    expect(operationIds.size).toBeGreaterThanOrEqual(18);
  });

  it("documents the exact refund completion path and the inventory idempotency routes", () => {
    const refund = loadContract("refund");
    expect(refund.paths["/api/refunds/{refundId}/complete"]?.post?.operationId).toBe(
      "completeRefund"
    );
    expect(Object.keys(refund.paths["/api/refunds/{refundId}/complete"].post.responses)).toEqual(
      expect.arrayContaining(["200", "400", "404", "409"])
    );
    const inventory = loadContract("inventory");
    expect(inventory.paths["/api/inventory/reservations"]?.post?.operationId).toBe(
      "reserveInventory"
    );
    expect(inventory.paths["/api/inventory/restocks"]?.post?.operationId).toBe("restockInventory");
    const notifications = loadContract("notifications");
    expect(notifications.paths["/api/notifications/dispatch"]?.post?.operationId).toBe(
      "dispatchOutbox"
    );
  });
});
