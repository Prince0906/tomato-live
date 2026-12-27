import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

/** An error the caller should see. Anything else becomes a generic 500. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown = null,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new ApiError(400, 'VALIDATION_ERROR', message, details);
export const unauthorized = (message: string, code = 'UNAUTHORIZED') => new ApiError(401, code, message);
export const forbidden = (message: string) => new ApiError(403, 'FORBIDDEN', message);
export const notFound = (message: string) => new ApiError(404, 'NOT_FOUND', message);
export const conflict = (code: string, message: string, details?: unknown) =>
  new ApiError(409, code, message, details);

const body = (code: string, message: string, details: unknown = null) => ({
  error: { code, message, details },
});

function fromZod(error: ZodError) {
  const details = error.issues.map((issue) => ({
    field: issue.path.join('.') || '(body)',
    message: issue.message,
  }));
  const summary = details.map((item) => `${item.field}: ${item.message}`).join('; ');
  return body('VALIDATION_ERROR', summary, details);
}

/** Every failure leaves through here, so every error has the same shape. */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0];
    reply.status(404).send(body('NOT_FOUND', `No route for ${request.method} ${path}`));
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof ApiError) {
      return reply.status(error.status).send(body(error.code, error.message, error.details));
    }
    if (error instanceof ZodError) return reply.status(400).send(fromZod(error));
    // Fastify's own errors, such as broken JSON or a body that is too large.
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send(body('BAD_REQUEST', error.message));
    }
    request.log.error(error);
    return reply.status(500).send(body('INTERNAL_ERROR', 'Something went wrong'));
  });
}
