import {
  createApp,
  createHttpServer,
  type AppOptions,
  type AppServices,
} from "../../server/app.js";
import type {
  PaymentCaptureInput,
  PaymentGateway,
} from "../../server/domains/checkout/payment-gateway.js";
import { fixedClock } from "../../server/infra/clock.js";
import type { Order } from "../../shared/domain-types.js";
import { createSequentialIdGenerator } from "../../shared/ids.js";

/** Frozen clock instant used by every public test unless it injects its own. */
export const TEST_CLOCK_INSTANT = "2027-03-15T12:00:00.000Z";

export function createTestApp(overrides: AppOptions = {}): AppServices {
  return createApp({
    clock: fixedClock(TEST_CLOCK_INSTANT),
    ids: createSequentialIdGenerator(),
    ...overrides,
  });
}

export interface SingleLineOrderOptions {
  orderId: string;
  sku?: string;
  quantity?: number;
  unitPriceCents?: number;
  customerName?: string;
}

export function createSingleLineOrder(
  app: AppServices,
  options: SingleLineOrderOptions
): Order {
  return app.checkout.createOrder({
    orderId: options.orderId,
    customerName: options.customerName ?? "Test Customer",
    lines: [
      {
        sku: options.sku ?? "SKU-TEST",
        quantity: options.quantity ?? 1,
        unitPriceCents: options.unitPriceCents ?? 1200,
      },
    ],
  });
}

type StockSeed = ReadonlyArray<{ sku: string; stock: number; name?: string }>;

export function seedStock(
  app: AppServices,
  items: Record<string, number> | StockSeed
): void {
  const normalized: Array<{ sku: string; stock: number; name?: string }> = Array.isArray(items)
    ? [...items]
    : Object.entries(items as Record<string, number>).map(([sku, stock]) => ({ sku, stock }));
  app.inventory.seedStock(
    normalized.map((item) => ({
      sku: item.sku,
      name: item.name ?? item.sku,
      stock: item.stock,
    }))
  );
}

export interface ScriptedGateway extends PaymentGateway {
  calls: PaymentCaptureInput[];
}

/**
 * Deterministic gateway stub. Each call consumes the next plan entry
 * ("fail" rejects, anything else succeeds); `calls` records every invocation.
 */
export function createScriptedGateway(
  plan: ReadonlyArray<"succeed" | "fail"> = []
): ScriptedGateway {
  const calls: PaymentCaptureInput[] = [];
  let index = 0;
  return {
    calls,
    async capture(input) {
      calls.push(input);
      const step = plan[index] ?? "succeed";
      index += 1;
      if (step === "fail") {
        throw new Error("Simulated gateway timeout");
      }
      return { reference: `gw-${calls.length}` };
    },
  };
}

export interface TestServer {
  app: AppServices;
  baseUrl: string;
  close: () => Promise<void>;
}

/** Starts the real loopback HTTP server on an ephemeral port. */
export async function startTestServer(options: AppOptions = {}): Promise<TestServer> {
  const { app, server } = createHttpServer({
    clock: fixedClock(TEST_CLOCK_INSTANT),
    ids: createSequentialIdGenerator(),
    ...options,
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected the test server to bind a TCP port.");
  }
  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export function postJson(baseUrl: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function captureError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the action to throw.");
}
