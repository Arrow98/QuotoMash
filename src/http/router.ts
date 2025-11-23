import type { IncomingMessage, ServerResponse } from 'node:http';
import { GatewayError, ValidationError } from '../errors.ts';
import type { Logger } from '../logger.ts';

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  requestId: string;
  readJson: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (statusCode: number, data: unknown, extraHeaders?: Record<string, string>) => void;
}

export type RouteHandler = (ctx: RouteContext) => Promise<void> | void;

interface RouteEntry {
  method: string;
  segments: string[];
  prefixWildcard: boolean;
  handler: RouteHandler;
}

export class Router {
  private readonly routes: RouteEntry[] = [];
  private readonly maxBodyBytes: number;
  private readonly logger: Logger;

  constructor(maxBodyBytes: number, logger: Logger) {
    this.maxBodyBytes = maxBodyBytes;
    this.logger = logger;
  }

  on(method: string, path: string, handler: RouteHandler): void {
    const prefixWildcard = path.endsWith('/*');
    const cleanPath = prefixWildcard ? path.slice(0, -2) : path;
    const segments = cleanPath.split('/').filter(Boolean);
    this.routes.push({
      method: method.toUpperCase(),
      segments,
      prefixWildcard,
      handler,
    });
  }

  async handle(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const reqSegments = url.pathname.split('/').filter(Boolean);

    res.setHeader('x-request-id', requestId);

    for (const route of this.routes) {
      if (route.method !== '*' && route.method !== method) continue;
      const params = matchSegments(route.segments, reqSegments, route.prefixWildcard);
      if (!params) continue;

      const ctx: RouteContext = {
        req,
        res,
        url,
        params,
        requestId,
        readJson: <T = Record<string, unknown>>() => readJsonBody<T>(req, this.maxBodyBytes),
        sendJson: (statusCode: number, data: unknown, extraHeaders?: Record<string, string>) =>
          sendJson(res, statusCode, data, extraHeaders),
      };

      try {
        await route.handler(ctx);
      } catch (err) {
        this.handleError(res, err, requestId);
      }
      return;
    }

    sendJson(res, 404, {
      error: { code: 'ROUTE_NOT_FOUND', message: `No route for ${method} ${url.pathname}` },
      requestId,
    });
  }

  private handleError(res: ServerResponse, err: unknown, requestId: string): void {
    if (res.headersSent) return;
    if (err instanceof GatewayError) {
      sendJson(
        res,
        err.statusCode,
        { error: { code: err.code, message: err.message }, requestId },
        err.headers,
      );
      return;
    }
    this.logger.error('Unhandled gateway error', {
      error: err instanceof Error ? err.message : String(err),
    });
    sendJson(res, 500, {
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      requestId,
    });
  }
}

function matchSegments(
  pattern: string[],
  actual: string[],
  prefixWildcard: boolean,
): Record<string, string> | null {
  if (!prefixWildcard && pattern.length !== actual.length) return null;
  if (prefixWildcard && actual.length < pattern.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i += 1) {
    const p = pattern[i]!;
    const a = actual[i]!;
    if (p.startsWith(':')) {
      params[p.slice(1)] = decodeURIComponent(a);
    } else if (p !== a) {
      return null;
    }
  }
  if (prefixWildcard) {
    params['*'] = `/${actual.slice(pattern.length).join('/')}`;
  }
  return params;
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes: number): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new GatewayError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    throw new ValidationError('Request body must not be empty');
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new ValidationError('Request body must be valid JSON');
  }
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  data: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
