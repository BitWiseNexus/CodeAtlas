import type { CurrentUserResponse, LoginErrorCode } from '@codeatlas/shared';
import { Router, type Response } from 'express';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { baseCookieOptions, readCookie } from '../../lib/cookies.js';
import { AppError, unauthenticated } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import { SESSION_COOKIE, sessionCookieOptions, type SessionStore } from '../../lib/session.js';
import { requireAuth } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { LOGIN_TTL_SECONDS, LoginError, type AuthService } from './service.js';

/** Pre-login cookie that ties a sign-in attempt to the browser that started it. */
export const OAUTH_COOKIE = 'codeatlas_oauth';

/** Sign-in attempts per client address. Looser than it sounds: each sign-in uses two. */
const AUTH_RATE_LIMIT = { name: 'auth', limit: 20, windowMs: 15 * 60 * 1000 } as const;

const loginQuerySchema = z.strictObject({
  // Checked properly by the service; an unusable value falls back to the home page.
  returnTo: z.string().max(2048).optional(),
});

/**
 * What GitHub sends to the callback. Not strict: GitHub may add parameters, and a problem
 * here must end in a redirect to the login page rather than a JSON error.
 */
const callbackQuerySchema = z.object({
  code: z.string().min(1).max(512).optional(),
  state: z.string().min(1).max(256).optional(),
  error: z.string().max(100).optional(),
});

export interface AuthRouterDependencies {
  env: Pick<Env, 'NODE_ENV'>;
  logger: Logger;
  redis: Redis;
  sessions: SessionStore;
  auth: AuthService;
}

export function createAuthRouter(deps: AuthRouterDependencies): Router {
  const { env, logger, redis, sessions, auth } = deps;
  const router = Router();

  const sessionCookie = sessionCookieOptions(env);
  const oauthCookie = {
    ...baseCookieOptions(env),
    // Sent only to the two sign-in endpoints.
    path: '/api/v1/auth/github',
    maxAge: LOGIN_TTL_SECONDS * 1000,
  };

  const signInLimiter = rateLimit({ redis, logger, ...AUTH_RATE_LIMIT });

  /** Sends the browser back to the web app's login page with a fixed error code. */
  function redirectToLogin(res: Response, code: LoginErrorCode): void {
    res.redirect(302, `${auth.webOrigin}/login?error=${code}`);
  }

  // Responses here depend on the session or carry one-time values; never cache them.
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get(
    '/github/login',
    signInLimiter,
    validate({ query: loginQuerySchema }, async ({ query }, _req, res) => {
      const { redirectUrl, binding } = await auth.startLogin(query.returnTo);
      res.cookie(OAUTH_COOKIE, binding, oauthCookie);
      res.redirect(302, redirectUrl);
    }),
  );

  router.get('/github/callback', signInLimiter, async (req, res) => {
    const binding = readCookie(req, OAUTH_COOKIE);
    res.clearCookie(OAUTH_COOKIE, oauthCookie);

    const query = callbackQuerySchema.safeParse(req.query);
    if (!query.success) {
      redirectToLogin(res, 'invalid_state');
      return;
    }
    const { code, state, error } = query.data;

    try {
      if (error !== undefined) {
        // GitHub reports a refusal (for example the user pressing "Cancel") this way.
        if (state !== undefined) {
          await auth.cancelLogin(state);
        }
        redirectToLogin(res, error === 'access_denied' ? 'access_denied' : 'login_failed');
        return;
      }
      if (code === undefined || state === undefined) {
        redirectToLogin(res, 'invalid_state');
        return;
      }

      const { userId, returnTo } = await auth.completeLogin({ state, code, binding });

      // Never keep a session ID that existed before authentication (session fixation).
      const previous = res.locals.session;
      if (previous !== undefined) {
        await sessions.destroy(previous.id);
      }
      const session = await sessions.create(userId);

      // Replace whatever `loadSession` queued for the old session.
      res.removeHeader('Set-Cookie');
      res.clearCookie(OAUTH_COOKIE, oauthCookie);
      res.cookie(SESSION_COOKIE, session.id, sessionCookie);
      res.redirect(302, `${auth.webOrigin}${returnTo}`);
    } catch (caught) {
      if (caught instanceof LoginError) {
        logger.info(
          { requestId: res.locals.requestId, code: caught.code, reason: caught.message },
          'sign-in rejected',
        );
        redirectToLogin(res, caught.code);
        return;
      }
      // This is a page navigation, so even an unexpected failure ends on the login page.
      // The detail goes to the log, under the request ID.
      logger.error(
        {
          requestId: res.locals.requestId,
          err: caught instanceof AppError ? (caught.cause ?? caught) : caught,
        },
        'sign-in failed',
      );
      redirectToLogin(res, 'login_failed');
    }
  });

  router.get('/me', requireAuth, async (_req, res) => {
    const session = res.locals.session;
    if (session === undefined) {
      throw unauthenticated();
    }

    const user = await auth.getCurrentUser(session.userId);
    if (user === null) {
      // The account was deleted while the session was still alive.
      await sessions.destroy(session.id);
      res.removeHeader('Set-Cookie');
      res.clearCookie(SESSION_COOKIE, sessionCookie);
      throw unauthenticated();
    }

    const body: CurrentUserResponse = { data: user };
    res.json(body);
  });

  router.post('/logout', requireAuth, async (_req, res) => {
    const session = res.locals.session;
    if (session !== undefined) {
      await sessions.destroy(session.id);
    }
    // Drop the renewal queued by `loadSession`, then tell the browser to forget the cookie.
    res.removeHeader('Set-Cookie');
    res.clearCookie(SESSION_COOKIE, sessionCookie);
    res.status(204).end();
  });

  return router;
}
