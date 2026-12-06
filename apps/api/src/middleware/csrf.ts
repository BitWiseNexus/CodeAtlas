import type { RequestHandler } from 'express';
import type { Env } from '../config/env.js';
import { csrfRejected } from '../lib/errors.js';

/** Methods that must not change state and therefore need no CSRF check. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const CSRF_HEADER_VALUE = 'codeatlas';

/**
 * CSRF defence for cookie-authenticated requests, on top of `SameSite=Lax` cookies.
 *
 * Every state-changing request must carry `X-Requested-With: codeatlas` and an `Origin`
 * equal to the web app's origin. A form or script on another site cannot do either: custom
 * headers need a CORS preflight, which only the web origin passes, and browsers set
 * `Origin` themselves. A request without an `Origin` header is rejected too.
 */
export function csrfProtection(env: Pick<Env, 'WEB_ORIGIN'>): RequestHandler {
  const allowedOrigin = new URL(env.WEB_ORIGIN).origin;

  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }

    if (req.get('x-requested-with') !== CSRF_HEADER_VALUE || req.get('origin') !== allowedOrigin) {
      next(csrfRejected());
      return;
    }
    next();
  };
}
