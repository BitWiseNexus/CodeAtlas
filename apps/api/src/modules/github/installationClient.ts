import type { Octokit } from '@octokit/rest';
import type { Logger } from '../../lib/logger.js';
import type { AppAuth } from './appAuth.js';
import { createOctokit } from './userClient.js';

export interface InstallationClientDependencies {
  appAuth: AppAuth;
  logger: Logger;
  fetch: typeof fetch;
}

/**
 * Returns a function that builds an Octokit client acting as a GitHub App installation.
 * The installation token is obtained here and handed only to Octokit, so callers never
 * hold it. Use this for repository data; use the user's client to check what a user may see.
 */
export function createInstallationClientFactory(deps: InstallationClientDependencies) {
  return async function getInstallationOctokit(installationId: bigint): Promise<Octokit> {
    const token = await deps.appAuth.installationToken(installationId);
    return createOctokit(token, deps.fetch, deps.logger);
  };
}
