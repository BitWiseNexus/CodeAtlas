import { parseSetCookie } from 'cookie';
import type { Express } from 'express';
import request from 'supertest';
import { OCTOCAT, type FakeGithub, type FakeGithubUser } from './fakeGithub.js';

export const LOGIN_PATH = '/api/v1/auth/github/login';
export const CALLBACK_PATH = '/api/v1/auth/github/callback';

/** The `Set-Cookie` headers of a response, parsed, keyed by cookie name (last one wins). */
export function setCookies(response: request.Response) {
  const header = response.headers['set-cookie'] as string[] | string | undefined;
  const list = header === undefined ? [] : Array.isArray(header) ? header : [header];
  return new Map(
    list.map((line) => [parseSetCookie(line).name, { ...parseSetCookie(line), line }]),
  );
}

/**
 * Runs the whole sign-in flow the way a browser would: start, approve on (fake) GitHub,
 * follow the callback. Returns the cookie-holding agent, now signed in.
 */
export async function signIn(
  app: Express,
  github: FakeGithub,
  options: {
    user?: FakeGithubUser;
    returnTo?: string;
    agent?: ReturnType<typeof request.agent>;
  } = {},
) {
  const agent = options.agent ?? request.agent(app);

  const login = await agent
    .get(LOGIN_PATH)
    .query(options.returnTo === undefined ? {} : { returnTo: options.returnTo });
  if (login.status !== 302) {
    throw new Error(`Login did not redirect (HTTP ${String(login.status)})`);
  }

  const { code, state } = github.approve(login.headers['location'] ?? '', options.user ?? OCTOCAT);
  const callback = await agent.get(CALLBACK_PATH).query({ code, state });

  const sessionId = setCookies(callback).get('codeatlas_sid')?.value ?? '';
  return { agent, login, callback, code, state, sessionId };
}
