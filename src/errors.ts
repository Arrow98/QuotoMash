export class GatewayError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly headers?: Record<string, string>;

  constructor(statusCode: number, code: string, message: string, headers?: Record<string, string>) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.headers = headers;
  }
}

export class ValidationError extends GatewayError {
  constructor(message: string) {
    super(400, 'VALIDATION_ERROR', message);
  }
}

export class UnauthorizedError extends GatewayError {
  constructor(message = 'Missing or invalid credentials') {
    super(401, 'UNAUTHORIZED', message);
  }
}

export class ForbiddenError extends GatewayError {
  constructor(message = 'Insufficient API key scope') {
    super(403, 'FORBIDDEN', message);
  }
}

export class NotFoundError extends GatewayError {
  constructor(message: string) {
    super(404, 'NOT_FOUND', message);
  }
}

export class RateLimitError extends GatewayError {
  constructor(message: string, headers: Record<string, string>) {
    super(429, 'RATE_LIMIT_EXCEEDED', message, headers);
  }
}

export class QuotaExceededError extends GatewayError {
  constructor(message: string) {
    super(429, 'MONTHLY_QUOTA_EXCEEDED', message);
  }
}
