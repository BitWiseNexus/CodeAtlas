import type { ApiError } from '@codeatlas/shared';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { z } from 'zod';
import { AppError, notFound } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';

/** Shape of the errors thrown by Express's body parsers. */
const bodyParserErrorSchema = z.object({
  type: z.string(),
  status: z.number(),
});

/**
 * Converts anything thrown in a handler into an `AppError`.
 * Unknown errors become a generic 500 so no internal detail reaches the client.
 */
function toAppError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error;
  }

  const parsed = bodyParserErrorSchema.safeParse(error);
  if (parsed.success) {
    if (parsed.data.type === 'entity.too.large') {
      return new AppError('PAYLOAD_TOO_LARGE', 413, 'Request body is too large', { cause: error });
    }
    if (parsed.data.status >= 400 && parsed.data.status < 500) {
      return new AppError('VALIDATION_ERROR', 400, 'Request body could not be parsed', {
        cause: error,
      });
    }
  }

  return new AppError('INTERNAL_ERROR', 500, 'An unexpected error occurred', { cause: error });
}

/** Catches requests that matched no route. Mount after all routers. */
export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(notFound('Route not found'));
};

/**
 * Final error middleware: logs the error and sends the JSON error envelope.
 * Stack traces and causes are written to the log only.
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, req, res, next) => {
    if (res.headersSent) {
      // The response already started (for example mid-stream); let Express close it.
      next(error);
      return;
    }

    const appError = toAppError(error);
    const context = {
      requestId: res.locals.requestId,
      method: req.method,
      code: appError.code,
      status: appError.status,
    };

    if (appError.status >= 500) {
      logger.error({ ...context, err: appError.cause ?? appError }, 'request failed');
    } else {
      logger.info(context, 'request rejected');
    }

    const body: ApiError = {
      error: {
        code: appError.code,
        message: appError.message,
        ...(appError.details === undefined ? {} : { details: appError.details }),
        requestId: res.locals.requestId,
      },
    };

    res.status(appError.status).json(body);
  };
}
