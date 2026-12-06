import cors from 'cors';
import type { RequestHandler } from 'express';
import helmet from 'helmet';
import type { Env } from '../config/env.js';

/**
 * Security headers and the CORS policy.
 *
 * Only the configured web origin may call the API from a browser, with credentials, and
 * only with the headers the web app actually sends. In development the browser reaches
 * the API through the Vite proxy (same origin), so CORS matters when the two are served
 * from different origins.
 */
export function securityMiddleware(env: Pick<Env, 'WEB_ORIGIN'>): RequestHandler[] {
  return [
    helmet(),
    cors({
      origin: env.WEB_ORIGIN,
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
      allowedHeaders: ['Content-Type', 'X-Requested-With'],
      exposedHeaders: ['X-Request-Id', 'Retry-After'],
      maxAge: 600,
    }),
  ];
}
