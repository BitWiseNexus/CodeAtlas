import { apiErrorSchema } from '@codeatlas/shared';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createBareApp,
  createTestContext,
  resetDatabase,
  type TestContext,
} from '../../test/context.js';
import {
  createRequireRepositoryAccess,
  loadedRepository,
  type RepositoryAccessDependencies,
} from './repositoryAccess.js';

let ctx: TestContext;
let ownerId: string;
let strangerId: string;
let repositoryId: string;
/** Every lookup the guard made, to prove when it does not touch the database. */
let lookups: { userId: string; repositoryId: string }[];

beforeAll(async () => {
  ctx = await createTestContext();
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  lookups = [];

  const owner = await ctx.db.user.create({ data: { githubUserId: 1n, login: 'owner' } });
  const stranger = await ctx.db.user.create({ data: { githubUserId: 2n, login: 'stranger' } });
  const repository = await ctx.db.repository.create({
    data: {
      userId: owner.id,
      githubRepoId: 42n,
      owner: 'owner',
      name: 'private-thing',
      fullName: 'owner/private-thing',
      isPrivate: true,
      defaultBranch: 'main',
      trackedBranch: 'main',
    },
  });
  ownerId = owner.id;
  strangerId = stranger.id;
  repositoryId = repository.id;
});

afterAll(async () => {
  await ctx.close();
});

const findOwned: RepositoryAccessDependencies['findOwned'] = (userId, id) => {
  lookups.push({ userId, repositoryId: id });
  return ctx.db.repository.findFirst({ where: { id, userId } });
};

/**
 * A minimal app with one guarded route per mode, acting as the user named in the
 * `x-test-user` header (standing in for the session middleware).
 */
function guardedApp(): Express {
  const requireRepositoryAccess = createRequireRepositoryAccess({ findOwned });

  return createBareApp((app) => {
    app.use((req, res, next) => {
      const userId = req.get('x-test-user');
      if (userId) {
        res.locals.session = { id: 'session', userId, createdAt: new Date().toISOString() };
      }
      next();
    });
    app.get('/repositories/:repositoryId/things', requireRepositoryAccess(), (_req, res) => {
      res.json({ fullName: loadedRepository(res).fullName });
    });
    app.get(
      '/repositories/:repositoryId',
      requireRepositoryAccess({ allowRevoked: true }),
      (_req, res) => {
        res.json({ fullName: loadedRepository(res).fullName });
      },
    );
    app.get('/unguarded', (_req, res) => {
      res.json({ fullName: loadedRepository(res).fullName });
    });
  });
}

function as(userId: string, path: string) {
  return request(guardedApp()).get(path).set('x-test-user', userId);
}

describe('requireRepositoryAccess', () => {
  it('loads the repository for its owner', async () => {
    const response = await as(ownerId, `/repositories/${repositoryId}/things`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ fullName: 'owner/private-thing' });
    expect(lookups).toEqual([{ userId: ownerId, repositoryId }]);
  });

  it('answers 404 to another user, exactly as for an ID that does not exist', async () => {
    const foreign = await as(strangerId, `/repositories/${repositoryId}/things`);
    const missing = await as(
      strangerId,
      '/repositories/0193a5c2-7b1e-7c3a-9f00-000000000001/things',
    );

    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect({ ...apiErrorSchema.parse(foreign.body).error, requestId: '' }).toEqual({
      ...apiErrorSchema.parse(missing.body).error,
      requestId: '',
    });
    expect(foreign.text).not.toContain('private-thing');
  });

  it('answers 401 without a session and looks nothing up', async () => {
    const response = await request(guardedApp()).get(`/repositories/${repositoryId}/things`);

    expect(response.status).toBe(401);
    expect(lookups).toEqual([]);
  });

  it.each(['abc', '42', `${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(11)}`, '%00'])(
    'rejects the malformed ID %j before any lookup',
    async (id) => {
      const response = await as(ownerId, `/repositories/${id}/things`);

      expect(response.status).toBe(400);
      expect(apiErrorSchema.parse(response.body).error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [{ path: 'params.repositoryId', message: 'Invalid UUID' }],
      });
      expect(lookups).toEqual([]);
    },
  );

  it('blocks a repository whose GitHub access was revoked, except where allowed', async () => {
    await ctx.db.repository.update({
      where: { id: repositoryId },
      data: { status: 'access_revoked' },
    });

    const blocked = await as(ownerId, `/repositories/${repositoryId}/things`);
    const allowed = await as(ownerId, `/repositories/${repositoryId}`);
    const stranger = await as(strangerId, `/repositories/${repositoryId}/things`);

    expect(blocked.status).toBe(403);
    expect(apiErrorSchema.parse(blocked.body).error.code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect(allowed.status).toBe(200);
    // Ownership is checked first: a stranger never learns that the repository was revoked.
    expect(stranger.status).toBe(404);
  });

  it.each(['pending', 'indexing', 'ready', 'failed'] as const)(
    'lets the owner through while the repository is %s',
    async (status) => {
      await ctx.db.repository.update({ where: { id: repositoryId }, data: { status } });

      expect((await as(ownerId, `/repositories/${repositoryId}/things`)).status).toBe(200);
    },
  );

  it('fails loudly if a route reads the repository without the guard', async () => {
    const response = await as(ownerId, '/unguarded');

    expect(response.status).toBe(500);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('INTERNAL_ERROR');
  });
});
