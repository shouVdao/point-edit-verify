/** Error body shared by every JSON endpoint. */
export interface ErrorBody {
  code: string;
  message: string;
  details?: unknown;
}

/**
 * Domain error carrying the HTTP status and stable machine-readable code.
 * Services throw it; the router turns it into an `ErrorBody` response.
 */
export class DomainError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: string, message: string, statusCode = 400, details?: unknown) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function isDomainError(value: unknown): value is DomainError {
  return value instanceof DomainError;
}

export function jsonResponse<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof DomainError) {
    const body: ErrorBody = {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
    return jsonResponse(body, error.statusCode);
  }
  return jsonResponse<ErrorBody>(
    { code: "INTERNAL_ERROR", message: "Unexpected server error." },
    500
  );
}
