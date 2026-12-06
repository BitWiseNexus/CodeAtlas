import { parseCookie } from 'cookie';
import type { CookieOptions, Request } from 'express';
import type { Env } from '../config/env.js';

/** Returns the value of one request cookie, or `undefined` when it is absent or empty. */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) {
    return undefined;
  }
  const value = parseCookie(header)[name];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Attributes shared by every cookie the API sets: unreadable from scripts, sent only over
 * HTTPS in production, and not sent on cross-site subrequests. `Lax` (not `Strict`) is
 * required because the sign-in callback is a top-level navigation coming from github.com.
 */
export function baseCookieOptions(env: Pick<Env, 'NODE_ENV'>): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
  };
}
