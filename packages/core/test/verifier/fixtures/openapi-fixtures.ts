/**
 * Shared OpenAPI 3.x spec builder for direction-sensitive contract diff tests
 * (split from the former external-evidence.test.ts in M1.2-2.5A; content unchanged).
 */
export const makeSpec = (opts: {
  reqParams?: unknown[];
  reqBody?: unknown;
  resp200Schema?: unknown;
  extraPaths?: Record<string, unknown>;
  components?: Record<string, unknown>;
}) =>
  JSON.stringify({
    openapi: "3.0.3",
    paths: {
      "/api/orders/{orderId}/pay": {
        post: {
          ...(opts.reqParams ? { parameters: opts.reqParams } : {}),
          ...(opts.reqBody !== undefined ? { requestBody: opts.reqBody } : {}),
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: opts.resp200Schema ?? {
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
      ...(opts.extraPaths ?? {}),
    },
    ...(opts.components ? { components: opts.components } : {}),
  });
