import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

declare global {
  // Express exposes `res.locals` typing through this global interface.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      requestId: string;
    }
  }
}

/**
 * Assigns a server-generated ID to every request and returns it as `X-Request-Id`.
 * Client-supplied IDs are ignored so they cannot be used to forge log entries.
 */
export const requestId: RequestHandler = (_req, res, next) => {
  const id = randomUUID();
  res.locals.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
};
