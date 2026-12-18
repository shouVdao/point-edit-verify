import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PayOrderResponse } from "../shared/domain-types.js";
import { errorResponse } from "../shared/http.js";
import { createSequentialIdGenerator, type IdGenerator } from "../shared/ids.js";
import { defaultSeedData, type SeedData } from "./config.js";
import { createBillingRoutes } from "./domains/billing/routes.js";
import { BillingRepository } from "./domains/billing/repository.js";
import { BillingService } from "./domains/billing/service.js";
import { createSandboxPaymentGateway, type PaymentGateway } from "./domains/checkout/payment-gateway.js";
import { OrderRepository, PaymentRepository } from "./domains/checkout/repository.js";
import { createCheckoutRoutes } from "./domains/checkout/routes.js";
import { CheckoutService } from "./domains/checkout/service.js";
import { InventoryRepository } from "./domains/inventory/repository.js";
import { createInventoryRoutes } from "./domains/inventory/routes.js";
import { InventoryService } from "./domains/inventory/service.js";
import {
  createDefaultOutboxDispatcher,
  type OutboxDispatcher,
} from "./domains/notifications/outbox.js";
import { NotificationRepository } from "./domains/notifications/repository.js";
import { createNotificationsRoutes } from "./domains/notifications/routes.js";
import { NotificationsService } from "./domains/notifications/service.js";
import { RefundRepository } from "./domains/refund/repository.js";
import { createRefundRoutes } from "./domains/refund/routes.js";
import { RefundService } from "./domains/refund/service.js";
import type { Clock } from "./infra/clock.js";
import { createSystemClock } from "./infra/clock.js";
import { InMemoryDb } from "./infra/in-memory-db.js";
import { createIdempotencyStore } from "./infra/idempotency-store.js";
import { createInMemoryOutboxStore, type OutboxStore } from "./infra/outbox-store.js";
import { createUnitOfWork, type UnitOfWork } from "./infra/unit-of-work.js";
import { createRouter } from "./router.js";

/**
 * Everything `createApp` accepts can be replaced for tests. The defaults are
 * deterministic except for the wall clock: in-memory db, sequential ids,
 * database-backed outbox, sandbox gateway, default dispatcher and a serialised
 * snapshot-based unit of work.
 */
export interface AppOptions {
  clock?: Clock;
  ids?: IdGenerator;
  db?: InMemoryDb;
  unitOfWork?: UnitOfWork;
  paymentGateway?: PaymentGateway;
  outboxStore?: OutboxStore;
  outboxDispatcher?: OutboxDispatcher;
  /** `"default"` loads the demo data; an object preloads those tables. */
  seed?: SeedData | "default";
}

export interface AppServices {
  clock: Clock;
  ids: IdGenerator;
  db: InMemoryDb;
  unitOfWork: UnitOfWork;
  paymentGateway: PaymentGateway;
  outboxStore: OutboxStore;
  outboxDispatcher: OutboxDispatcher;
  inventory: InventoryService;
  checkout: CheckoutService;
  billing: BillingService;
  refund: RefundService;
  notifications: NotificationsService;
  /** Fetch-API handler for the whole `/api` surface (used by tests and dev). */
  fetch: (request: Request) => Promise<Response>;
  /** Node `http` adapter used by the Vite middleware and `createHttpServer`. */
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

export interface HttpServerHandle {
  app: AppServices;
  server: http.Server;
}

function applySeed(seed: SeedData, db: InMemoryDb, outboxStore: OutboxStore): void {
  for (const item of seed.inventory ?? []) {
    db.collection("inventoryItems").set(item.sku, { ...item });
  }
  for (const order of seed.orders ?? []) {
    db.collection("orders").set(order.orderId, {
      ...order,
      lines: order.lines.map((line) => ({ ...line })),
    });
  }
  for (const payment of seed.payments ?? []) {
    db.collection("payments").set(payment.paymentId, { ...payment });
  }
  for (const reservation of seed.reservations ?? []) {
    db.collection("reservations").set(reservation.reservationId, { ...reservation });
  }
  for (const restock of seed.restocks ?? []) {
    db.collection("restocks").set(restock.restockId, { ...restock });
  }
  for (const invoice of seed.invoices ?? []) {
    db.collection("invoices").set(invoice.invoiceId, {
      ...invoice,
      lines: invoice.lines.map((line) => ({ ...line })),
    });
  }
  for (const refund of seed.refunds ?? []) {
    db.collection("refunds").set(refund.refundId, { ...refund });
  }
  for (const message of seed.outbox ?? []) {
    outboxStore.enqueue({ ...message, payload: { ...message.payload } });
  }
  for (const notification of seed.notifications ?? []) {
    db.collection("notifications").set(notification.notificationId, { ...notification });
  }
}

/**
 * Composition root: wires infrastructure, repositories, domain services and
 * the HTTP router. Tests build an app with `createApp({ clock, ids, seed,
 * paymentGateway, outboxStore, outboxDispatcher, ... })` to observe or inject
 * any port without touching production code.
 */
export function createApp(options: AppOptions = {}): AppServices {
  const clock = options.clock ?? createSystemClock();
  const ids = options.ids ?? createSequentialIdGenerator();
  const db = options.db ?? new InMemoryDb();
  const unitOfWork = options.unitOfWork ?? createUnitOfWork(db);
  const paymentGateway = options.paymentGateway ?? createSandboxPaymentGateway();
  const outboxStore = options.outboxStore ?? createInMemoryOutboxStore(db);
  const outboxDispatcher = options.outboxDispatcher ?? createDefaultOutboxDispatcher();

  const orderRepository = new OrderRepository(db);
  const paymentRepository = new PaymentRepository(db);
  const inventoryRepository = new InventoryRepository(db);
  const invoiceRepository = new BillingRepository(db);
  const refundRepository = new RefundRepository(db);
  const notificationRepository = new NotificationRepository(db);

  const inventory = new InventoryService({ repository: inventoryRepository, clock, ids });
  const notifications = new NotificationsService({
    notifications: notificationRepository,
    outboxStore,
    dispatcher: outboxDispatcher,
    clock,
    ids,
  });
  const checkout = new CheckoutService({
    orders: orderRepository,
    payments: paymentRepository,
    inventory,
    paymentGateway,
    idempotency: createIdempotencyStore<PayOrderResponse>(),
    clock,
    ids,
  });
  const billing = new BillingService({
    invoices: invoiceRepository,
    orders: orderRepository,
    clock,
    ids,
  });
  const refund = new RefundService({
    refunds: refundRepository,
    orders: orderRepository,
    payments: paymentRepository,
    inventory,
    notifications,
    uow: unitOfWork,
    clock,
    ids,
  });

  const seed = options.seed === "default" ? defaultSeedData() : options.seed;
  if (seed) {
    applySeed(seed, db, outboxStore);
  }

  const fetchApi = createRouter([
    ...createCheckoutRoutes(checkout),
    ...createInventoryRoutes(inventory),
    ...createBillingRoutes(billing),
    ...createRefundRoutes(refund),
    ...createNotificationsRoutes(notifications),
  ]);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = req.method ?? "GET";
      const host = typeof req.headers.host === "string" ? req.headers.host : "127.0.0.1";
      const requestUrl = `http://${host}${req.url ?? "/"}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") {
          headers.set(key, value);
        } else if (Array.isArray(value)) {
          headers.set(key, value.join(", "));
        }
      }
      let requestBody: string | undefined;
      if (method !== "GET" && method !== "HEAD") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
        }
        if (chunks.length > 0) {
          requestBody = Buffer.concat(chunks).toString("utf8");
        }
      }
      const request = new Request(requestUrl, {
        method,
        headers,
        ...(requestBody !== undefined && requestBody.length > 0 ? { body: requestBody } : {}),
      });
      const response = await fetchApi(request);
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });
      res.writeHead(response.status, responseHeaders);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      const response = errorResponse(error);
      if (!res.headersSent) {
        res.writeHead(response.status, { "content-type": "application/json; charset=utf-8" });
      }
      res.end(await response.text());
    }
  };

  return {
    clock,
    ids,
    db,
    unitOfWork,
    paymentGateway,
    outboxStore,
    outboxDispatcher,
    inventory,
    checkout,
    billing,
    refund,
    notifications,
    fetch: fetchApi,
    handle,
  };
}

/** Real loopback HTTP server around `createApp` (tests bind it to port 0). */
export function createHttpServer(options: AppOptions = {}): HttpServerHandle {
  const app = createApp(options);
  const server = http.createServer((req, res) => {
    void app.handle(req, res);
  });
  return { app, server };
}
