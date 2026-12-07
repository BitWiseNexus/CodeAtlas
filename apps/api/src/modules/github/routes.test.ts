import {
  apiErrorSchema,
  connectableRepositoriesResponseSchema,
  githubInstallationsResponseSchema,
} from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestContext,
  CSRF_HEADERS,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import {
  createFakeGithub,
  HUBOT,
  OCTOCAT,
  type FakeGithub,
  type FakeInstallation,
  type FakeRepository,
} from '../../../test/fakeGithub.js';
import { signIn } from '../../../test/signIn.js';

const INSTALLATIONS = '/api/v1/github/installations';
const ACME = { login: 'acme', id: 9_000_001, type: 'Organization' };

let ctx: TestContext;
let github: FakeGithub;

beforeAll(async () => {
  ctx = await createTestContext({ fetch: (...args) => github.fetch(...args) });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  github = createFakeGithub();
});

afterAll(async () => {
  await ctx.close();
});

type Agent = Awaited<ReturnType<typeof signIn>>['agent'];

/** The CodeAtlas ID the API assigned to a GitHub installation, as this user sees it. */
async function installationIdFor(agent: Agent, installation: FakeInstallation): Promise<string> {
  const response = await agent.get(INSTALLATIONS);
  const { data } = githubInstallationsResponseSchema.parse(response.body);
  const found = data.installations.find((item) => item.githubInstallationId === installation.id);
  if (!found) {
    throw new Error('Installation is not visible to this user');
  }
  return found.id;
}

function repositoriesPath(installationId: string): string {
  return `${INSTALLATIONS}/${installationId}/repositories`;
}

describe('GET /github/installations', () => {
  it('requires a session', async () => {
    const response = await request(ctx.app).get(INSTALLATIONS);

    expect(response.status).toBe(401);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('UNAUTHENTICATED');
    expect(github.calls.installations).toBe(0);
  });

  it('lists the installations the user can use and where to install the app', async () => {
    const installation = github.install({
      account: OCTOCAT,
      repositories: [github.addRepository({ owner: 'octocat', name: 'hello-world' })],
    });
    const { agent } = await signIn(ctx.app, github);

    const response = await agent.get(INSTALLATIONS);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const { data } = githubInstallationsResponseSchema.parse(response.body);
    expect(data.installUrl).toBe('https://github.com/apps/codeatlas-test/installations/new');
    expect(data.installations).toEqual([
      {
        id: expect.any(String) as string,
        githubInstallationId: installation.id,
        accountLogin: 'octocat',
        accountType: 'User',
        repositorySelection: 'selected',
        suspended: false,
        settingsUrl: `https://github.com/settings/installations/${String(installation.id)}`,
      },
    ]);
  });

  it('returns an empty list, still with the install link, when the app is installed nowhere', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await agent.get(INSTALLATIONS);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        installations: [],
        installUrl: 'https://github.com/apps/codeatlas-test/installations/new',
      },
    });
  });

  it('records each installation once, keeps its ID stable and follows changes on GitHub', async () => {
    const installation = github.install({
      account: ACME,
      selection: 'all',
      repositories: [github.addRepository({ owner: 'octocat', name: 'hello-world' })],
    });
    const { agent } = await signIn(ctx.app, github);

    const first = await installationIdFor(agent, installation);
    installation.suspended_at = '2026-12-06T10:00:00Z';
    installation.repository_selection = 'selected';
    const second = await agent.get(INSTALLATIONS);

    const { data } = githubInstallationsResponseSchema.parse(second.body);
    expect(data.installations[0]).toMatchObject({
      id: first,
      accountLogin: 'acme',
      accountType: 'Organization',
      repositorySelection: 'selected',
      suspended: true,
    });

    const rows = await ctx.db.githubInstallation.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first,
      installationId: BigInt(installation.id),
      accountGithubId: BigInt(ACME.id),
      suspendedAt: new Date('2026-12-06T10:00:00Z'),
      deletedAt: null,
    });
  });

  it('shows each user only the installations GitHub says they can use', async () => {
    const mine = github.install({
      account: OCTOCAT,
      repositories: [github.addRepository({ owner: 'octocat', name: 'mine' })],
    });
    const shared = github.addRepository({ owner: 'acme', name: 'shared', private: true });
    const org = github.install({
      account: ACME,
      repositories: [
        shared,
        github.addRepository({ owner: 'acme', name: 'secret', private: true }),
      ],
    });
    github.grant(HUBOT, shared);
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });

    const forOctocat = githubInstallationsResponseSchema.parse(
      (await octocat.agent.get(INSTALLATIONS)).body,
    );
    const forHubot = githubInstallationsResponseSchema.parse(
      (await hubot.agent.get(INSTALLATIONS)).body,
    );

    expect(forOctocat.data.installations.map((item) => item.githubInstallationId)).toEqual([
      mine.id,
    ]);
    expect(forHubot.data.installations.map((item) => item.githubInstallationId)).toEqual([org.id]);
  });

  it('asks the user to sign in again when they revoked the app on GitHub', async () => {
    const { agent } = await signIn(ctx.app, github);
    github.revokeAuthorization(OCTOCAT);

    const response = await agent.get(INSTALLATIONS);

    expect(response.status).toBe(401);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('GITHUB_REAUTH_REQUIRED');
  });

  it.each(['network', 'server-error', 'rate-limit'] as const)(
    'answers 502 when GitHub fails with a %s',
    async (mode) => {
      const { agent } = await signIn(ctx.app, github);
      github.failWith(mode);

      const response = await agent.get(INSTALLATIONS);

      expect(response.status).toBe(502);
      const { error } = apiErrorSchema.parse(response.body);
      expect(error.code).toBe('GITHUB_UNAVAILABLE');
      expect(JSON.stringify(response.body)).not.toMatch(/rate limit|Unicorn|fetch failed/i);
    },
  );
});

describe('GET /github/installations/:installationId/repositories', () => {
  let installation: FakeInstallation;
  let helloWorld: FakeRepository;
  let privateRepo: FakeRepository;

  beforeEach(() => {
    helloWorld = github.addRepository({
      owner: 'octocat',
      name: 'Hello-World',
      description: 'My first repository',
    });
    privateRepo = github.addRepository({
      owner: 'octocat',
      name: 'secret-plans',
      private: true,
      defaultBranch: 'trunk',
    });
    installation = github.install({ account: OCTOCAT, repositories: [helloWorld, privateRepo] });
  });

  it('requires a session', async () => {
    const response = await request(ctx.app).get(
      repositoriesPath('0193a5c2-7b1e-7c3a-9f00-000000000001'),
    );

    expect(response.status).toBe(401);
  });

  it('lists the repositories the installation grants', async () => {
    const { agent } = await signIn(ctx.app, github);
    const id = await installationIdFor(agent, installation);

    const response = await agent.get(repositoriesPath(id));

    expect(response.status).toBe(200);
    const body = connectableRepositoriesResponseSchema.parse(response.body);
    expect(body.meta).toEqual({
      page: 1,
      pageSize: 30,
      totalCount: 2,
      hasNextPage: false,
      incomplete: false,
    });
    expect(body.data).toEqual([
      {
        githubRepoId: helloWorld.id,
        fullName: 'octocat/Hello-World',
        isPrivate: false,
        description: 'My first repository',
        defaultBranch: 'main',
        htmlUrl: 'https://github.com/octocat/Hello-World',
        connectedRepositoryId: null,
      },
      {
        githubRepoId: privateRepo.id,
        fullName: 'octocat/secret-plans',
        isPrivate: true,
        description: null,
        defaultBranch: 'trunk',
        htmlUrl: 'https://github.com/octocat/secret-plans',
        connectedRepositoryId: null,
      },
    ]);
  });

  it('marks repositories this user has connected, and only this user’s', async () => {
    github.grant(HUBOT, helloWorld, privateRepo);
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const id = await installationIdFor(octocat.agent, installation);
    const connected = await octocat.agent
      .post('/api/v1/repositories')
      .set(CSRF_HEADERS)
      .send({ installationId: id, githubRepoId: helloWorld.id });
    expect(connected.status).toBe(201);

    const forOctocat = connectableRepositoriesResponseSchema.parse(
      (await octocat.agent.get(repositoriesPath(id))).body,
    );
    const forHubot = connectableRepositoriesResponseSchema.parse(
      (await hubot.agent.get(repositoriesPath(id))).body,
    );

    expect(forOctocat.data.map((item) => item.connectedRepositoryId)).toEqual([
      (connected.body as { data: { id: string } }).data.id,
      null,
    ]);
    expect(forHubot.data.map((item) => item.connectedRepositoryId)).toEqual([null, null]);
  });

  it('stores the visibility GitHub reports for this user’s connected repositories', async () => {
    github.grant(HUBOT, helloWorld);
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const id = await installationIdFor(octocat.agent, installation);
    for (const agent of [octocat.agent, hubot.agent]) {
      const connected = await agent
        .post('/api/v1/repositories')
        .set(CSRF_HEADERS)
        .send({ installationId: id, githubRepoId: helloWorld.id });
      expect(connected.status).toBe(201);
    }
    github.setVisibility(helloWorld, 'private');

    const response = await octocat.agent.get(repositoriesPath(id));

    expect(response.status).toBe(200);
    const rows = await ctx.db.repository.findMany({
      include: { user: { select: { login: true } } },
    });
    const visibility = Object.fromEntries(rows.map((row) => [row.user.login, row.isPrivate]));
    // Only the rows of the user who asked are written.
    expect(visibility).toEqual({ octocat: true, hubot: false });
  });

  it('shows a member of an organization only the repositories they can reach', async () => {
    const visible = github.addRepository({ owner: 'acme', name: 'visible', private: true });
    const hidden = github.addRepository({ owner: 'acme', name: 'hidden', private: true });
    const org = github.install({ account: ACME, repositories: [visible, hidden] });
    github.grant(HUBOT, visible);
    const { agent } = await signIn(ctx.app, github, { user: HUBOT });
    const id = await installationIdFor(agent, org);

    const response = await agent.get(repositoriesPath(id));

    const body = connectableRepositoriesResponseSchema.parse(response.body);
    expect(body.data.map((item) => item.fullName)).toEqual(['acme/visible']);
    expect(JSON.stringify(response.body)).not.toContain('hidden');
  });

  it('pages through a long list', async () => {
    const many = Array.from({ length: 35 }, (_, index) =>
      github.addRepository({ owner: 'octocat', name: `service-${String(index).padStart(2, '0')}` }),
    );
    const big = github.install({ account: { ...OCTOCAT, id: 77 }, repositories: many });
    const { agent } = await signIn(ctx.app, github);
    const id = await installationIdFor(agent, big);

    const first = connectableRepositoriesResponseSchema.parse(
      (await agent.get(repositoriesPath(id))).body,
    );
    const second = connectableRepositoriesResponseSchema.parse(
      (await agent.get(repositoriesPath(id)).query({ page: 2 })).body,
    );

    expect(first.data).toHaveLength(30);
    expect(first.meta).toMatchObject({ page: 1, totalCount: 35, hasNextPage: true });
    expect(second.data.map((item) => item.fullName)).toEqual([
      'octocat/service-30',
      'octocat/service-31',
      'octocat/service-32',
      'octocat/service-33',
      'octocat/service-34',
    ]);
    expect(second.meta).toMatchObject({ page: 2, totalCount: 35, hasNextPage: false });
  });

  it('searches the whole installation by name, ignoring case', async () => {
    // 230 repositories: three GitHub pages. The matches sit on the first and the last.
    const many = Array.from({ length: 230 }, (_, index) =>
      github.addRepository({
        owner: 'octocat',
        name: index === 3 || index === 225 ? `Payments-${String(index)}` : `repo-${String(index)}`,
      }),
    );
    const big = github.install({ account: { ...OCTOCAT, id: 78 }, repositories: many });
    const { agent } = await signIn(ctx.app, github);
    const id = await installationIdFor(agent, big);
    const before = github.calls.installationRepositories;

    const response = await agent.get(repositoriesPath(id)).query({ q: 'payMENTS' });

    const body = connectableRepositoriesResponseSchema.parse(response.body);
    expect(body.data.map((item) => item.fullName)).toEqual([
      'octocat/Payments-3',
      'octocat/Payments-225',
    ]);
    expect(body.meta).toEqual({
      page: 1,
      pageSize: 30,
      totalCount: 2,
      hasNextPage: false,
      incomplete: false,
    });
    expect(github.calls.installationRepositories - before).toBe(3);
  });

  it('returns an empty page when nothing matches the search', async () => {
    const { agent } = await signIn(ctx.app, github);
    const id = await installationIdFor(agent, installation);

    const response = await agent.get(repositoriesPath(id)).query({ q: 'no-such-thing' });

    expect(response.status).toBe(200);
    expect(connectableRepositoriesResponseSchema.parse(response.body).data).toEqual([]);
  });

  it('answers 404 for an installation ID that does not exist', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await agent.get(repositoriesPath('0193a5c2-7b1e-7c3a-9f00-000000000001'));

    expect(response.status).toBe(404);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('NOT_FOUND');
    expect(github.calls.installationRepositories).toBe(0);
  });

  it('answers 404 for an installation that exists but is not this user’s to use', async () => {
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const id = await installationIdFor(octocat.agent, installation);

    const browse = await hubot.agent.get(repositoriesPath(id));
    const search = await hubot.agent.get(repositoriesPath(id)).query({ q: 'secret' });

    for (const response of [browse, search]) {
      expect(response.status).toBe(404);
      expect(JSON.stringify(response.body)).not.toContain('secret-plans');
    }
  });

  it('answers 404 once the app has been uninstalled', async () => {
    const { agent } = await signIn(ctx.app, github);
    const id = await installationIdFor(agent, installation);
    github.uninstall(installation.id);

    const response = await agent.get(repositoriesPath(id));

    expect(response.status).toBe(404);
  });

  it.each([
    ['a malformed installation ID', 'not-a-uuid', {}, 'params.installationId'],
    ['page zero', null, { page: '0' }, 'query.page'],
    ['a page that is not a number', null, { page: 'two' }, 'query.page'],
    ['an empty search', null, { q: '   ' }, 'query.q'],
    ['an unknown parameter', null, { sort: 'name' }, 'query'],
  ])('rejects %s', async (_label, rawId, query, path) => {
    const { agent } = await signIn(ctx.app, github);
    const id = rawId ?? (await installationIdFor(agent, installation));
    const before = github.calls.installationRepositories;

    const response = await agent.get(repositoriesPath(id)).query(query);

    expect(response.status).toBe(400);
    const { error } = apiErrorSchema.parse(response.body);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(error.details)).toContain(path);
    expect(github.calls.installationRepositories).toBe(before);
  });

  it('never includes a GitHub token in a response', async () => {
    const { agent } = await signIn(ctx.app, github);
    const id = await installationIdFor(agent, installation);

    const bodies = [
      (await agent.get(INSTALLATIONS)).text,
      (await agent.get(repositoriesPath(id))).text,
    ].join('\n');

    expect(github.issuedTokens.length).toBeGreaterThan(0);
    for (const token of github.issuedTokens) {
      expect(bodies).not.toContain(token);
    }
  });
});
