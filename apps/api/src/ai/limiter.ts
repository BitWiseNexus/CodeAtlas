import { z } from 'zod';
import type { Redis } from '../lib/redis.js';
import { nextPacificMidnight, pacificDay } from './pacific.js';
import type { AiPriority, AiRole, RoleLimits } from './types.js';

/** The share of every limit that background work leaves to people at the screen. */
export const INTERACTIVE_RESERVE = 0.2;

const MINUTE_MS = 60_000;
/** How long the service's refusals are remembered when deciding how long to stay away. */
const STRIKE_MEMORY_MS = 60 * 60 * 1000;
const FIRST_BLOCK_MS = MINUTE_MS;
const LONGEST_BLOCK_MS = 30 * MINUTE_MS;

/**
 * Counts a call against the minute and the day in one step, or refuses it and changes
 * nothing. A call that alone exceeds a per-minute limit is let through when the minute is
 * still empty, because waiting could never make it fit.
 *
 * KEYS: minute counters, day counters, block marker.
 * ARGV: requests, tokens, requests/minute, tokens/minute, requests/day, minute TTL, day TTL.
 * Returns `{ allowed, scope, blockedUntil, requestsLeft, tokensLeft }`.
 */
const ACQUIRE_SCRIPT = `
local requests = tonumber(ARGV[1])
local tokens = tonumber(ARGV[2])
local rpm = tonumber(ARGV[3])
local tpm = tonumber(ARGV[4])
local rpd = tonumber(ARGV[5])

local blocked = redis.call('GET', KEYS[3])
if blocked then
  return { 0, 'blocked', blocked, 0, 0 }
end

local minuteRequests = tonumber(redis.call('HGET', KEYS[1], 'r') or '0')
local minuteTokens = tonumber(redis.call('HGET', KEYS[1], 't') or '0')
local dayRequests = tonumber(redis.call('HGET', KEYS[2], 'r') or '0')

local dayLeft = math.max(0, rpd - dayRequests)
local requestsLeft = math.min(dayLeft, math.max(0, rpm - minuteRequests))
local tokensLeft = math.max(0, tpm - minuteTokens)

if requests > dayLeft then
  if dayLeft == 0 then
    return { 0, 'day', '', 0, 0 }
  end
  -- Some of the day is left, only not this much: a smaller call can still pass.
  return { 0, 'minute', '', requestsLeft, tokensLeft }
end
local emptyMinute = minuteRequests == 0 and minuteTokens == 0
if not emptyMinute and (minuteRequests + requests > rpm or minuteTokens + tokens > tpm) then
  return { 0, 'minute', '', requestsLeft, tokensLeft }
end

redis.call('HINCRBY', KEYS[1], 'r', requests)
redis.call('HINCRBY', KEYS[1], 't', tokens)
redis.call('PEXPIRE', KEYS[1], ARGV[6])
redis.call('HINCRBY', KEYS[2], 'r', requests)
redis.call('HINCRBY', KEYS[2], 't', tokens)
redis.call('PEXPIRE', KEYS[2], ARGV[7])
return { 1, '', '', 0, 0 }
`;

/** Corrects the token counts of windows that still exist; never creates one. */
const ADJUST_SCRIPT = `
for index = 1, 2 do
  if redis.call('EXISTS', KEYS[index]) == 1 then
    local value = redis.call('HINCRBY', KEYS[index], 't', ARGV[1])
    if value < 0 then
      redis.call('HSET', KEYS[index], 't', 0)
    end
  end
end
return 1
`;

const acquireResultSchema = z.tuple([z.number(), z.string(), z.string(), z.number(), z.number()]);

export type AcquireResult =
  | { allowed: true }
  | {
      allowed: false;
      /** `day`: nothing more until the daily reset. `minute`: wait for the next minute. */
      scope: 'minute' | 'day';
      retryAt: Date;
      /** What would still fit right now. A smaller request may pass. */
      remaining: { requests: number; tokens: number };
    };

export interface RoleSnapshot {
  requestsToday: number;
  tokensToday: number;
  blockedUntil: Date | null;
}

export interface AiLimiter {
  /** The limits a call of this priority is held to. */
  capacity(role: AiRole, priority: AiPriority): RoleLimits;
  /** Reserves room for a call, or says when to come back. */
  acquire(
    role: AiRole,
    cost: { requests: number; tokens: number },
    priority: AiPriority,
  ): Promise<AcquireResult>;
  /** Corrects the token count once the service has said what a call really used. */
  adjust(role: AiRole, tokensDelta: number): Promise<void>;
  /**
   * Records that the service itself refused a call for quota, so that nobody tries again
   * too early: until the daily reset, or for a pause that grows with every refusal.
   */
  block(role: AiRole, scope: 'minute' | 'day', retryAfterMs: number | null): Promise<Date>;
  snapshot(role: AiRole): Promise<RoleSnapshot>;
  /** When the daily counts start again. */
  resetsAt(): Date;
}

export interface AiLimiterOptions {
  redis: Redis;
  limits: Readonly<Record<AiRole, RoleLimits>>;
  /** The clock. Tests replace it. */
  now?: () => Date;
}

/**
 * The budget for calls to the AI service, kept in Redis so the API and the worker share
 * one. Three fixed windows per role: requests and input tokens per minute, and requests
 * per Pacific day.
 *
 * If Redis cannot be reached, every method rejects: without a count nothing is sent.
 */
export function createAiLimiter(options: AiLimiterOptions): AiLimiter {
  const { redis, limits } = options;
  const now = options.now ?? (() => new Date());

  const minuteKey = (role: AiRole, at: Date) =>
    `ai:limit:${role}:minute:${String(Math.floor(at.getTime() / MINUTE_MS))}`;
  const dayKey = (role: AiRole, at: Date) => `ai:limit:${role}:day:${pacificDay(at)}`;
  const blockKey = (role: AiRole) => `ai:limit:${role}:blocked`;
  const strikeKey = (role: AiRole) => `ai:limit:${role}:strikes`;

  function capacity(role: AiRole, priority: AiPriority): RoleLimits {
    const full = limits[role];
    if (priority === 'interactive') {
      return full;
    }
    const share = (limit: number) => Math.max(1, Math.floor(limit * (1 - INTERACTIVE_RESERVE)));
    return {
      requestsPerMinute: share(full.requestsPerMinute),
      tokensPerMinute: share(full.tokensPerMinute),
      requestsPerDay: share(full.requestsPerDay),
    };
  }

  return {
    capacity,

    async acquire(role, cost, priority) {
      const at = now();
      const cap = capacity(role, priority);
      const raw: unknown = await redis.eval(
        ACQUIRE_SCRIPT,
        3,
        minuteKey(role, at),
        dayKey(role, at),
        blockKey(role),
        Math.max(0, Math.ceil(cost.requests)),
        Math.max(0, Math.ceil(cost.tokens)),
        cap.requestsPerMinute,
        cap.tokensPerMinute,
        cap.requestsPerDay,
        2 * MINUTE_MS,
        48 * 60 * MINUTE_MS,
      );
      const [allowed, scope, blockedUntil, requestsLeft, tokensLeft] =
        acquireResultSchema.parse(raw);
      if (allowed === 1) {
        return { allowed: true };
      }

      const midnight = nextPacificMidnight(at);
      if (scope === 'blocked') {
        const until = new Date(Number(blockedUntil));
        return {
          allowed: false,
          scope: until.getTime() >= midnight.getTime() ? 'day' : 'minute',
          retryAt: until,
          remaining: { requests: 0, tokens: 0 },
        };
      }
      const remaining = { requests: requestsLeft, tokens: tokensLeft };
      if (scope === 'day') {
        return { allowed: false, scope: 'day', retryAt: midnight, remaining };
      }
      return {
        allowed: false,
        scope: 'minute',
        retryAt: new Date((Math.floor(at.getTime() / MINUTE_MS) + 1) * MINUTE_MS),
        remaining,
      };
    },

    async adjust(role, tokensDelta) {
      const delta = Math.trunc(tokensDelta);
      if (delta === 0) {
        return;
      }
      const at = now();
      await redis.eval(ADJUST_SCRIPT, 2, minuteKey(role, at), dayKey(role, at), delta);
    },

    async block(role, scope, retryAfterMs) {
      const at = now();
      let until: Date;
      if (scope === 'day') {
        until = nextPacificMidnight(at);
      } else {
        const strikes = await redis.incr(strikeKey(role));
        await redis.pexpire(strikeKey(role), STRIKE_MEMORY_MS);
        const pause = Math.min(FIRST_BLOCK_MS * 2 ** Math.min(strikes - 1, 10), LONGEST_BLOCK_MS);
        until = new Date(at.getTime() + Math.max(pause, retryAfterMs ?? 0));
      }
      const ttl = Math.max(1, until.getTime() - at.getTime());
      await redis.set(blockKey(role), String(until.getTime()), 'PX', ttl);
      return until;
    },

    async snapshot(role) {
      const at = now();
      const [counts, blocked] = await Promise.all([
        redis.hmget(dayKey(role, at), 'r', 't'),
        redis.get(blockKey(role)),
      ]);
      const blockedUntil = blocked === null ? null : new Date(Number(blocked));
      return {
        requestsToday: Number(counts[0] ?? 0),
        tokensToday: Number(counts[1] ?? 0),
        blockedUntil:
          blockedUntil !== null && blockedUntil.getTime() > at.getTime() ? blockedUntil : null,
      };
    },

    resetsAt: () => nextPacificMidnight(now()),
  };
}
