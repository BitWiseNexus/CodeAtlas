import type { RequestHandler, Response } from 'express';
import { z } from 'zod';
import type { Repository } from '../generated/prisma/client.js';
import {
  notFound,
  repositoryAccessRevoked,
  unauthenticated,
  validationError,
} from '../lib/errors.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      /** Set by `requireRepositoryAccess`: the repository named in the path, owned by the user. */
      repository?: Repository;
    }
  }
}

const repositoryIdSchema = z.uuid();

export interface RepositoryAccessDependencies {
  /** Loads a repository only if it belongs to the user. */
  findOwned(userId: string, repositoryId: string): Promise<Repository | null>;
}

export interface RepositoryAccessOptions {
  /**
   * Let the request through even when GitHub access to the repository was revoked. Only
   * for viewing the repository's own record, for disconnecting it, and for starting an
   * index run, which asks GitHub again before it does anything.
   */
  allowRevoked?: boolean;
}

export type RequireRepositoryAccess = (options?: RepositoryAccessOptions) => RequestHandler;

/**
 * Builds the guard that every route with `:repositoryId` in its path must use.
 *
 * It loads the repository **together with** the signed-in user's ID, so a repository that
 * belongs to someone else answers exactly like one that does not exist: `404`. The loaded
 * record is left in `res.locals.repository`; routes must use that record (and resolve
 * child resources through it) rather than looking anything up by ID themselves.
 */
export function createRequireRepositoryAccess(
  deps: RepositoryAccessDependencies,
): RequireRepositoryAccess {
  return (options = {}) =>
    async (req, res, next) => {
      const session = res.locals.session;
      if (session === undefined) {
        throw unauthenticated();
      }

      // Checked before any database access; a malformed ID never reaches a query.
      const id = repositoryIdSchema.safeParse(req.params['repositoryId']);
      if (!id.success) {
        throw validationError([{ path: 'params.repositoryId', message: 'Invalid UUID' }]);
      }

      const repository = await deps.findOwned(session.userId, id.data);
      if (repository === null) {
        throw notFound('Repository not found');
      }
      if (repository.status === 'access_revoked' && options.allowRevoked !== true) {
        throw repositoryAccessRevoked();
      }

      res.locals.repository = repository;
      next();
    };
}

/** The repository loaded by `requireRepositoryAccess` for this request. */
export function loadedRepository(res: Response): Repository {
  const repository = res.locals.repository;
  if (repository === undefined) {
    throw new Error('Route is missing the requireRepositoryAccess middleware');
  }
  return repository;
}
