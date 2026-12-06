import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, resetDatabase, type TestContext } from '../../test/context.js';
import { createDb } from './db.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
});

afterAll(async () => {
  await ctx.close();
});

describe('migrations applied to an empty database', () => {
  it('runs against the dedicated test database', async () => {
    const [row] = await ctx.db.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;

    expect(row?.name).toBe('codeatlas_test');
  });

  it('enables the vector and pg_trgm extensions', async () => {
    const rows = await ctx.db.$queryRaw<{ extname: string }[]>`
      SELECT extname FROM pg_extension WHERE extname IN ('vector', 'pg_trgm') ORDER BY extname
    `;

    expect(rows.map((row) => row.extname)).toEqual(['pg_trgm', 'vector']);
  });

  it('can compute a vector distance', async () => {
    const [row] = await ctx.db.$queryRaw<{ distance: number }[]>`
      SELECT ('[1,0,0]'::vector <=> '[0,1,0]'::vector)::float8 AS distance
    `;

    expect(row?.distance).toBeCloseTo(1);
  });

  it('records every migration as applied', async () => {
    const rows = await ctx.db.$queryRaw<{ migration_name: string; finished: boolean }[]>`
      SELECT migration_name, finished_at IS NOT NULL AS finished FROM _prisma_migrations
    `;

    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every((row) => row.finished)).toBe(true);
  });

  it('creates the users table with the documented columns', async () => {
    const columns = await ctx.db.$queryRaw<{ column_name: string; data_type: string }[]>`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users'
      ORDER BY ordinal_position
    `;

    expect(Object.fromEntries(columns.map((c) => [c.column_name, c.data_type]))).toEqual({
      id: 'uuid',
      github_user_id: 'bigint',
      login: 'text',
      name: 'text',
      avatar_url: 'text',
      created_at: 'timestamp with time zone',
      updated_at: 'timestamp with time zone',
      last_login_at: 'timestamp with time zone',
    });
  });
});

describe('users table', () => {
  it('stores a user with a generated UUIDv7 and timestamps', async () => {
    // Larger than a 32-bit integer and than Number.MAX_SAFE_INTEGER, to prove bigint storage.
    const githubUserId = 9_007_199_254_740_993n;

    const created = await ctx.db.user.create({ data: { githubUserId, login: 'octocat' } });
    const found = await ctx.db.user.findUniqueOrThrow({ where: { githubUserId } });

    expect(created.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(found.githubUserId).toBe(githubUserId);
    expect(found.login).toBe('octocat');
    expect(found.name).toBeNull();
    expect(found.lastLoginAt).toBeNull();
    expect(found.createdAt).toBeInstanceOf(Date);
    expect(found.updatedAt).toBeInstanceOf(Date);
  });

  it('rejects a second user with the same GitHub ID', async () => {
    await ctx.db.user.create({ data: { githubUserId: 42n, login: 'first' } });

    await expect(
      ctx.db.user.create({ data: { githubUserId: 42n, login: 'second' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('starts every test with an empty table', async () => {
    expect(await ctx.db.user.count()).toBe(0);
  });
});

describe('resetDatabase', () => {
  it('refuses to truncate a database that is not a test database', async () => {
    const maintenanceUrl = new URL(ctx.env.DATABASE_URL);
    maintenanceUrl.pathname = '/postgres';
    const other = createDb(maintenanceUrl.toString());

    await expect(resetDatabase(other)).rejects.toThrow(/not a test database/);

    await other.$disconnect();
  });
});
