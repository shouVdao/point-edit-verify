import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { CheckoutError, type CheckoutService } from "./checkout-service.js";
import type { PayOrderRequest } from "./models.js";

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim().length > 0 ? JSON.parse(raw) : {};
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown
): void {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

export function createCheckoutHttpServer(service: CheckoutService): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const payMatch = /^\/api\/orders\/([^/]+)\/pay$/.exec(url.pathname);

    if (req.method === "POST" && payMatch) {
      const orderId = decodeURIComponent(payMatch[1]!);
      try {
        const body = (await readJsonBody(req)) as Partial<PayOrderRequest>;
        const result = service.payOrder(orderId, {
          idempotencyKey: String(body.idempotencyKey ?? ""),
          amount: Number(body.amount),
        });
        writeJson(res, 200, result);
      } catch (err) {
        if (err instanceof CheckoutError) {
          writeJson(res, err.statusCode, {
            code: err.code,
            message: err.message,
          });
        } else {
          writeJson(res, 400, {
            code: "INVALID_REQUEST",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    const getMatch = /^\/api\/orders\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && getMatch) {
      const orderId = decodeURIComponent(getMatch[1]!);
      const order = service.getOrder(orderId);
      if (!order) {
        writeJson(res, 404, { code: "ORDER_NOT_FOUND", message: "Not found" });
        return;
      }
      writeJson(res, 200, order);
      return;
    }

    writeJson(res, 404, { code: "NOT_FOUND", message: "Route not found" });
  });
}
