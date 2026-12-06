import type { CookieOptions } from 'express';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import { baseCookieOptions } from './cookies.js';
import { randomToken, sha256Hex } from './crypto.js';
import type { Redis } from './redis.js';

export const SESSION_COOKIE = 'codeatlas_sid';

/** Sessions expire after this much inactivity; every authenticated request renews them. */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Session IDs are 32 random bytes, base64url encoded. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const sessionDataSchema = z.object({
  userId: z.uuid(),
  createdAt: z.iso.datetime(),
});

export interface Session {
  /** The opaque value held in the browser cookie. Never log it. */
  id: string;
  userId: string;
  createdAt: string;
}

export interface SessionStore {
  /** Starts a new session with a fresh random ID. */
  create(userId: string): Promise<Session>;
  /** Returns the session and renews its expiry, or `null` if it is unknown or expired. */
  get(id: string): Promise<Session | null>;
  destroy(id: string): Promise<void>;
}

/**
 * Redis only ever sees a hash of the session ID, so a copy of the Redis data does not
 * contain usable session cookies.
 */
function redisKey(id: string): string {
  return `session:${sha256Hex(id)}`;
}

/**
 * Server-side sessions in Redis (ADR-009). The cookie carries only a random ID; all session
 * data stays on the server, and deleting the Redis key ends the session immediately.
 */
export function createSessionStore(redis: Redis): SessionStore {
  return {
    async create(userId) {
      const id = randomToken(32);
      const data = { userId, createdAt: new Date().toISOString() };
      await redis.set(redisKey(id), JSON.stringify(data), 'EX', SESSION_TTL_SECONDS);
      return { id, ...data };
    },

    async get(id) {
      // Reject anything that cannot be one of our IDs before spending a Redis call on it.
      if (!SESSION_ID_PATTERN.test(id)) {
        return null;
      }

      const raw = await redis.getex(redisKey(id), 'EX', SESSION_TTL_SECONDS);
      if (raw === null) {
        return null;
      }

      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return null;
      }
      const parsed = sessionDataSchema.safeParse(json);
      return parsed.success ? { id, ...parsed.data } : null;
    },

    async destroy(id) {
      if (SESSION_ID_PATTERN.test(id)) {
        await redis.del(redisKey(id));
      }
    },
  };
}

/** Attributes of the session cookie. The same object must be used to set and to clear it. */
export function sessionCookieOptions(env: Pick<Env, 'NODE_ENV'>): CookieOptions {
  return {
    ...baseCookieOptions(env),
    path: '/',
    maxAge: SESSION_TTL_SECONDS * 1000,
  };
}
