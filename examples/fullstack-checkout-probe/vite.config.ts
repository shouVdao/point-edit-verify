import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { pevVitePlugin } from "@pev/vite";
import { CheckoutError, CheckoutService } from "./server/checkout-service.js";
import type { PayOrderRequest } from "./server/models.js";

function checkoutDevApiPlugin(): Plugin {
  const service = new CheckoutService();
  service.seedInventory({ sku: "SKU-WIDGET", availableStock: 10 });
  service.seedOrder({
    orderId: "ord-1001",
    sku: "SKU-WIDGET",
    quantity: 2,
    amount: 199,
    status: "PENDING",
  });

  return {
    name: "pev-fullstack-checkout-dev-api",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        const payMatch = /^\/api\/orders\/([^/]+)\/pay$/.exec(reqUrl.pathname);
        if (req.method === "POST" && payMatch) {
          const orderId = decodeURIComponent(payMatch[1]!);
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          }
          try {
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = (raw.trim().length > 0 ? JSON.parse(raw) : {}) as Partial<PayOrderRequest>;
            const result = service.payOrder(orderId, {
              idempotencyKey: String(body.idempotencyKey ?? ""),
              amount: Number(body.amount),
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(result));
          } catch (err) {
            const status = err instanceof CheckoutError ? err.statusCode : 400;
            res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                code: err instanceof CheckoutError ? err.code : "INVALID_REQUEST",
                message: err instanceof Error ? err.message : String(err),
              })
            );
          }
          return;
        }

        const getMatch = /^\/api\/orders\/([^/]+)$/.exec(reqUrl.pathname);
        if (req.method === "GET" && getMatch) {
          const orderId = decodeURIComponent(getMatch[1]!);
          const order = service.getOrder(orderId);
          if (!order) {
            res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ code: "ORDER_NOT_FOUND", message: "Not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(order));
          return;
        }

        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [pevVitePlugin(), react(), tailwindcss(), checkoutDevApiPlugin()],
  server: {
    host: "127.0.0.1",
    port: 5174,
  },
});
