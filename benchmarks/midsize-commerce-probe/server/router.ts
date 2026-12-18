import { DomainError, errorResponse, jsonResponse } from "../shared/http.js";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface RouteContext {
  request: Request;
  params: Record<string, string>;
  query: URLSearchParams;
  /** Parsed JSON body, or `undefined` when the request had no body. */
  body: unknown;
}

export type RouteHandler = (context: RouteContext) => Promise<Response> | Response;

export interface RouteDefinition {
  method: HttpMethod;
  /** Express-style path, e.g. `/api/orders/:orderId/pay`. */
  path: string;
  handler: RouteHandler;
}

interface CompiledRoute {
  method: HttpMethod;
  segments: string[];
  handler: RouteHandler;
}

function splitPath(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function matchPath(
  pattern: readonly string[],
  segments: readonly string[]
): Record<string, string> | null {
  if (pattern.length !== segments.length) {
    return null;
  }
  const params: Record<string, string> = {};
  for (let index = 0; index < pattern.length; index += 1) {
    const part = pattern[index] ?? "";
    const actual = segments[index] ?? "";
    if (part.startsWith(":")) {
      try {
        params[part.slice(1)] = decodeURIComponent(actual);
      } catch {
        return null;
      }
    } else if (part !== actual) {
      return null;
    }
  }
  return params;
}

/**
 * Tiny dependency-free router over the Fetch API. It parses JSON bodies,
 * matches `:param` path segments, and converts thrown `DomainError`s (or any
 * other error) into JSON error responses.
 */
export function createRouter(
  routes: readonly RouteDefinition[]
): (request: Request) => Promise<Response> {
  const compiled: CompiledRoute[] = routes.map((route) => ({
    method: route.method,
    segments: splitPath(route.path),
    handler: route.handler,
  }));

  return async (request: Request): Promise<Response> => {
    const method: string = request.method.toUpperCase();
    try {
      const url = new URL(request.url);
      const segments = splitPath(url.pathname);
      let body: unknown;
      if (method !== "GET" && method !== "DELETE" && method !== "HEAD") {
        const raw = await request.text();
        if (raw.trim().length > 0) {
          try {
            body = JSON.parse(raw);
          } catch {
            throw new DomainError("INVALID_JSON", "Request body is not valid JSON.", 400);
          }
        }
      }
      let pathMatched = false;
      for (const route of compiled) {
        const params = matchPath(route.segments, segments);
        if (params === null) {
          continue;
        }
        pathMatched = true;
        if (route.method !== method) {
          continue;
        }
        return await route.handler({ request, params, query: url.searchParams, body });
      }
      if (pathMatched) {
        return jsonResponse(
          {
            code: "METHOD_NOT_ALLOWED",
            message: `Method ${method} is not allowed for ${url.pathname}.`,
          },
          405
        );
      }
      return jsonResponse(
        { code: "ROUTE_NOT_FOUND", message: `No route matches ${method} ${url.pathname}.` },
        404
      );
    } catch (error) {
      return errorResponse(error);
    }
  };
}
