import type { Octokit } from '@octokit/rest';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { TokenCipher } from '../../lib/crypto.js';
import type { Db, DbClient } from '../../lib/db.js';
import { githubUnavailable } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import { createGithubApi, type GithubApi, type GithubInstallationInfo } from './api.js';
import { createAppAuth } from './appAuth.js';
import { saveCredentials, sealGrant, type SealedCredentials } from './credentials.js';
import { createInstallationClientFactory } from './installationClient.js';
import { findInstallation, recordInstallations, type InstallationRecord } from './installations.js';
import { createOAuthClient } from './oauth.js';
import {
  createRepositorySourceFactory,
  type RepositorySource,
  type RepositorySourceTarget,
} from './source.js';
import { createOctokit, createUserClientFactory } from './userClient.js';

export { InstallationNotFoundError } from './appAuth.js';
export { OAuthRejectedError } from './oauth.js';
export type { GithubApi, GithubInstallationInfo, GithubRepositoryInfo } from './api.js';
export { parseRepositoryInfo } from './api.js';
export type { SealedCredentials } from './credentials.js';
export type { InstallationRecord } from './installations.js';
export { SourceNotAccessibleError } from './source.js';
export type {
  RepositorySource,
  RepositorySourceTarget,
  RepositoryTree,
  TreeEntry,
} from './source.js';

/** The parts of a GitHub account CodeAtlas keeps. Email is deliberately not requested. */
export interface GithubProfile {
  githubUserId: bigint;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

const githubUserSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1).max(100),
  name: z.string().max(300).nullish(),
  avatar_url: z.string().max(2000).nullish(),
});

/** Only an `https:` avatar is kept, because the web app renders it as an image source. */
function safeAvatarUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

export interface GithubModule {
  /** The GitHub page that asks the user to authorize the app. */
  authorizeUrl(params: { state: string; codeChallenge: string; redirectUri: string }): string;
  /**
   * Finishes a sign-in: exchanges the authorization code and reads the user's profile.
   * The tokens come back encrypted. Throws `OAuthRejectedError` if GitHub refuses the code.
   */
  exchangeCode(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<{ profile: GithubProfile; credentials: SealedCredentials }>;
  /** Stores a user's encrypted credentials. Accepts a transaction handle. */
  saveCredentials(db: DbClient, userId: string, credentials: SealedCredentials): Promise<void>;
  /** An Octokit client acting as the user, with the token refreshed if needed. */
  getUserOctokit(userId: string): Promise<Octokit>;
  /**
   * An Octokit client acting as an installation of the app, for reading repository data.
   * Takes GitHub's numeric installation ID.
   */
  getInstallationOctokit(installationId: bigint): Promise<Octokit>;
  /** GitHub calls made as a user, validated and with failures mapped to API errors. */
  readonly api: GithubApi;
  /** The GitHub page that installs the app on an account or on more repositories. */
  readonly installUrl: string;
  /** Stores installations GitHub reported; returns CodeAtlas IDs by GitHub installation ID. */
  recordInstallations(
    installations: readonly GithubInstallationInfo[],
  ): Promise<Map<bigint, string>>;
  /** Looks an installation up by its CodeAtlas ID. */
  findInstallation(id: string): Promise<InstallationRecord | null>;
  /**
   * Read access to a repository's content for background work. Throws
   * `SourceNotAccessibleError` when GitHub no longer allows it.
   */
  getRepositorySource(target: RepositorySourceTarget): Promise<RepositorySource>;
}

export interface GithubDependencies {
  env: Pick<
    Env,
    | 'GITHUB_APP_CLIENT_ID'
    | 'GITHUB_APP_CLIENT_SECRET'
    | 'GITHUB_APP_SLUG'
    | 'GITHUB_APP_PRIVATE_KEY'
  >;
  db: Db;
  redis: Redis;
  logger: Logger;
  cipher: TokenCipher;
  /** Replaceable so tests can stand in for GitHub. */
  fetch: typeof fetch;
}

/**
 * The only place GitHub tokens exist in plaintext. Other modules get encrypted credentials
 * or a ready-made client from here, never a token.
 */
export function createGithubModule(deps: GithubDependencies): GithubModule {
  const { env, db, redis, logger, cipher } = deps;

  const oauth = createOAuthClient({
    clientId: env.GITHUB_APP_CLIENT_ID,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET,
    fetch: deps.fetch,
  });

  const getUserOctokit = createUserClientFactory({
    db,
    redis,
    logger,
    cipher,
    oauth,
    fetch: deps.fetch,
  });

  const appAuth = createAppAuth({
    clientId: env.GITHUB_APP_CLIENT_ID,
    privateKeyBase64: env.GITHUB_APP_PRIVATE_KEY,
    redis,
    cipher,
    logger,
    fetch: deps.fetch,
  });

  async function fetchProfile(accessToken: string): Promise<GithubProfile> {
    let data: unknown;
    try {
      ({ data } = await createOctokit(
        accessToken,
        deps.fetch,
        logger,
      ).rest.users.getAuthenticated());
    } catch (error) {
      throw githubUnavailable(error);
    }

    const parsed = githubUserSchema.safeParse(data);
    if (!parsed.success) {
      throw githubUnavailable(new Error('Unexpected response from GitHub for the user profile'));
    }
    return {
      githubUserId: BigInt(parsed.data.id),
      login: parsed.data.login,
      name: parsed.data.name ?? null,
      avatarUrl: safeAvatarUrl(parsed.data.avatar_url),
    };
  }

  const getInstallationOctokit = createInstallationClientFactory({
    appAuth,
    logger,
    fetch: deps.fetch,
  });

  return {
    authorizeUrl: (params) => oauth.authorizeUrl(params),

    async exchangeCode(params) {
      const grant = await oauth.exchangeCode(params);
      const profile = await fetchProfile(grant.accessToken);
      return { profile, credentials: sealGrant(cipher, grant) };
    },

    saveCredentials,

    getUserOctokit,

    getInstallationOctokit,

    api: createGithubApi({ getUserOctokit, logger }),

    installUrl: `https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new`,

    recordInstallations: (installations) => recordInstallations(db, installations),
    findInstallation: (id) => findInstallation(db, id),

    getRepositorySource: createRepositorySourceFactory({
      getUserOctokit,
      getInstallationOctokit,
      findInstallation: (id) => findInstallation(db, id),
      fetch: deps.fetch,
    }),
  };
}
