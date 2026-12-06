import type { RequestHandler } from 'express';
import type { Env } from '../config/env.js';
import { readCookie } from '../lib/cookies.js';
import { serviceUnavailable, unauthenticated } from '../lib/errors.js';
import {
  SESSION_COOKIE,
  sessionCookieOptions,
  type Session,
  type SessionStore,
} from '../lib/session.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      /** Set by `loadSession` when the request carries a valid session cookie. */
      session?: Session;
    }
  }
}

/**
 * Looks up the session named by the request cookie and, if it is valid, puts it in
 * `res.locals.session`. Never rejects an anonymous request; `requireAuth` does that.
 *
 * A valid session is renewed on every request (Redis expiry and cookie lifetime), which is
 * what makes the 7-day expiry sliding. A cookie that names no session is cleared.
 *
 * If Redis cannot be reached the request fails with `503`: a request that presents a
 * session cookie must not be silently treated as anonymous.
 */
export function loadSession(sessions: SessionStore, env: Pick<Env, 'NODE_ENV'>): RequestHandler {
  const cookieOptions = sessionCookieOptions(env);

  return async (req, res, next) => {
    const id = readCookie(req, SESSION_COOKIE);
    if (id === undefined) {
      next();
      return;
    }

    let session: Session | null;
    try {
      session = await sessions.get(id);
    } catch (error) {
      next(serviceUnavailable('Sign-in is temporarily unavailable', error));
      return;
    }

    if (session === null) {
      res.clearCookie(SESSION_COOKIE, cookieOptions);
    } else {
      res.locals.session = session;
      res.cookie(SESSION_COOKIE, session.id, cookieOptions);
    }
    next();
  };
}

/** Rejects the request with `401 UNAUTHENTICATED` unless `loadSession` found a session. */
export const requireAuth: RequestHandler = (_req, res, next) => {
  if (res.locals.session === undefined) {
    next(unauthenticated());
    return;
  }
  next();
};
