import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { apiErrorSchema, repositoryResponseSchema, type Repository } from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { archiveOf } from '../../../test/archives.js';
import {
  createTestContext,
  resetDatabase,
  resetRedis,
  TEST_WEBHOOK_SECRET,
  type TestContext,
} from '../../../test/context.js';
import {
  createFakeGithub,
  OCTOCAT,
  type FakeGithub,
  type FakeInstallation,
  type FakeRepository,
} from '../../../test/fakeGithub.js';
import {
  connectRepository,
  createTestOrchestrator,
  installationIdFor,
  REPOSITORIES,
  type Agent,
} from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import { createLogger } from '../../lib/logger.js';
import { signatureFor } from './signature.js';

const WEBHOOK = '/api/v1/webhooks/github';
const ZERO_SHA = '0'.repeat(40);

let ctx: TestContext;
let github: FakeGithub;
let agent: Agent;
let installation: FakeInstallation;
let privateRepo: FakeRepository;
let publicRepo: FakeRepository;
let tempRoot: string;
const logLines: string[] = [];

beforeAll(async () => {
  const logger = createLogger(
    { NODE_ENV: 'test', LOG_LEVEL: 'debug' },
    'api',
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    }),
  );
  ctx = await createTestContext({ fetch: (...args) => github.fetch(...args), logger });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  logLines.length = 0;
  ctx.queue.jobs.length = 0;
  github = createFakeGithub();
  privateRepo = github.addRepository({ owner: 'octocat', name: 'secret-plans', private: true });
  publicRepo = github.addRepository({ owner: 'octocat', name: 'Hello-World' });
  installation = github.install({ account: OCTOCAT, repositories: [privateRepo, publicRepo] });
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-webhooks-test-'));
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
});

interface DeliveryOptions {
  deliveryId?: string;
  /** Replaces the JSON of the payload. */
  body?: string;
  /** Replaces the correct signature; `null` leaves the header out. */
  signature?: string | null;
  contentType?: string;
  app?: TestContext['app'];
}

/** Sends a delivery the way GitHub does, signed with the test secret unless told otherwise. */
function deliver(event: string | null, payload: unknown, options: DeliveryOptions = {}) {
  const body = options.body ?? JSON.stringify(payload);
  let call = request(options.app ?? ctx.app)
    .post(WEBHOOK)
    .set('X-GitHub-Delivery', options.deliveryId ?? randomUUID())
    .set('Content-Type', options.contentType ?? 'application/json');
  if (event !== null) {
    call = call.set('X-GitHub-Event', event);
  }
  const signature =
    options.signature === undefined
      ? signatureFor(TEST_WEBHOOK_SECRET, Buffer.from(body, 'utf8'))
      : options.signature;
  if (signature !== null) {
    call = call.set('X-Hub-Signature-256', signature);
  }
  return call.send(body);
}

function errorOf(response: request.Response) {
  return apiErrorSchema.parse(response.body).error;
}

/** The repository object as GitHub puts it in a payload. */
function repositoryPayload(repo: FakeRepository) {
  return {
    id: repo.id,
    name: repo.name,
    full_name: repo.full_name,
    owner: repo.owner,
    private: repo.private,
    description: repo.description,
    default_branch: repo.default_branch,
    language: repo.language,
    html_url: repo.html_url,
  };
}

function pushPayload(repo: FakeRepository, after: string, overrides: Record<string, unknown> = {}) {
  return {
    ref: `refs/heads/${repo.default_branch}`,
    before: ZERO_SHA,
    after,
    created: false,
    deleted: false,
    forced: false,
    repository: repositoryPayload(repo),
    installation: { id: installation.id },
    head_commit: { id: after, message: 'Add the TOP-SECRET launch plan' },
    ...overrides,
  };
}

/** Connects the private repository through the installation and indexes it. */
async function indexedPrivate(): Promise<{ repository: Repository; head: string }> {
  const head = github.push(privateRepo, await archiveOf({ 'src/a.ts': 'export const a = 1;\n' }));
  const repository = await connectRepository(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: privateRepo.id,
  });
  await createTestOrchestrator(ctx, github, { tempRoot }).run(repository.latestRun?.id ?? '', {
    finalAttempt: true,
  });
  ctx.queue.jobs.length = 0;
  return { repository, head };
}

async function fetchRepository(repositoryId: string): Promise<Repository> {
  const response = await agent.get(`${REPOSITORIES}/${repositoryId}`);
  expect(response.status).toBe(200);
  return repositoryResponseSchema.parse(response.body).data;
}

function rowOf(repositoryId: string) {
  return ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } });
}

function runsOf(repositoryId: string) {
  return ctx.db.indexRun.findMany({ where: { repositoryId }, orderBy: { id: 'asc' } });
}

describe('POST /webhooks/github: authentication', () => {
  it('accepts a signed delivery without a session, cookie or CSRF header', async () => {
    const response = await deliver('ping', { zen: 'Keep it logically awesome.', hook_id: 1 });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: { outcome: 'ignored' } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await ctx.db.webhookDelivery.findMany()).toMatchObject([
      { event: 'ping', status: 'ignored', errorMessage: null },
    ]);
  });

  it('refuses a delivery without a signature, or with one made with another secret', async () => {
    const payload = pushPayload(publicRepo, 'a'.repeat(40));
    const body = JSON.stringify(payload);

    const unsigned = await deliver('push', payload, { signature: null });
    const otherSecret = await deliver('push', payload, {
      signature: signatureFor('another-secret-entirely-0000', Buffer.from(body, 'utf8')),
    });
    const sha1 = await deliver('push', payload, { signature: `sha1=${'a'.repeat(40)}` });

    for (const response of [unsigned, otherSecret, sha1]) {
      expect(response.status).toBe(401);
      expect(errorOf(response).code).toBe('UNAUTHENTICATED');
    }
    expect(await ctx.db.webhookDelivery.count()).toBe(0);
  });

  it('refuses a body changed after it was signed', async () => {
    const payload = pushPayload(publicRepo, 'a'.repeat(40));
    const signature = signatureFor(TEST_WEBHOOK_SECRET, Buffer.from(JSON.stringify(payload)));

    const response = await deliver('push', null, {
      body: JSON.stringify({ ...payload, after: 'b'.repeat(40) }),
      signature,
    });

    expect(response.status).toBe(401);
    expect(await ctx.db.webhookDelivery.count()).toBe(0);
  });

  it('answers 503 when no webhook secret is configured', async () => {
    const unconfigured = await createTestContext({ env: { GITHUB_WEBHOOK_SECRET: '' } });
    try {
      const response = await deliver('ping', { zen: 'x' }, { app: unconfigured.app });

      expect(response.status).toBe(503);
      expect(errorOf(response).code).toBe('SERVICE_UNAVAILABLE');
      expect(await ctx.db.webhookDelivery.count()).toBe(0);
    } finally {
      await unconfigured.close();
    }
  });

  it('refuses a signed delivery without its headers, of another content type, or not JSON', async () => {
    const noEvent = await deliver(null, { zen: 'x' });
    const form = await deliver('ping', null, {
      body: 'payload=%7B%7D',
      contentType: 'application/x-www-form-urlencoded',
    });
    const notJson = await deliver('ping', null, { body: '{"zen": ' });

    for (const response of [noEvent, form, notJson]) {
      expect(response.status).toBe(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    }
    expect(await ctx.db.webhookDelivery.count()).toBe(0);
  });
});

describe('POST /webhooks/github: deliveries', () => {
  it('acts on a delivery once, however often GitHub sends it', async () => {
    const { repository } = await indexedPrivate();
    const after = github.push(privateRepo, await archiveOf({ 'src/a.ts': 'export const a = 2;' }));
    const deliveryId = randomUUID();

    const first = await deliver('push', pushPayload(privateRepo, after), { deliveryId });
    const again = await deliver('push', pushPayload(privateRepo, after), { deliveryId });

    expect(first.status).toBe(202);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ data: { outcome: 'duplicate' } });
    expect(ctx.queue.jobs).toHaveLength(1);
    expect(await runsOf(repository.id)).toHaveLength(2);
    expect(await ctx.db.webhookDelivery.count()).toBe(1);
  });

  it('handles again a delivery whose earlier handling failed or was abandoned, but not one in progress', async () => {
    const payload = { zen: 'x' };
    await ctx.db.webhookDelivery.createMany({
      data: [
        { deliveryId: 'failed-before', event: 'ping', status: 'failed' },
        {
          deliveryId: 'abandoned',
          event: 'ping',
          status: 'received',
          receivedAt: new Date(Date.now() - 5 * 60_000),
        },
        { deliveryId: 'in-progress', event: 'ping', status: 'received' },
      ],
    });

    const failed = await deliver('ping', payload, { deliveryId: 'failed-before' });
    const abandoned = await deliver('ping', payload, { deliveryId: 'abandoned' });
    const inProgress = await deliver('ping', payload, { deliveryId: 'in-progress' });

    expect(failed.body).toEqual({ data: { outcome: 'ignored' } });
    expect(abandoned.body).toEqual({ data: { outcome: 'ignored' } });
    expect(inProgress.body).toEqual({ data: { outcome: 'duplicate' } });
    const rows = await ctx.db.webhookDelivery.findMany({ orderBy: { deliveryId: 'asc' } });
    expect(rows.map((row) => [row.deliveryId, row.status])).toEqual([
      ['abandoned', 'ignored'],
      ['failed-before', 'ignored'],
      ['in-progress', 'received'],
    ]);
  });

  it('records GitHub IDs and the outcome, never the payload', async () => {
    const response = await deliver('installation', {
      action: 'new_permissions_accepted',
      installation: { id: installation.id },
      sender: { login: 'octocat' },
    });

    expect(response.status).toBe(200);
    const [row] = await ctx.db.webhookDelivery.findMany();
    expect(row).toMatchObject({
      event: 'installation',
      action: 'new_permissions_accepted',
      installationId: BigInt(installation.id),
      githubRepoId: null,
      status: 'ignored',
    });
    expect(Object.keys(row ?? {})).not.toContain('payload');
  });

  it('marks a malformed payload of a handled event as failed, with a fixed message', async () => {
    const response = await deliver('push', {
      ref: 'refs/heads/main',
      after: 'not-a-sha',
      repository: { id: publicRepo.id },
    });

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    expect(await ctx.db.webhookDelivery.findMany()).toMatchObject([
      {
        event: 'push',
        status: 'failed',
        errorMessage: 'The payload did not have the expected shape',
      },
    ]);
  });
});

describe('POST /webhooks/github: push', () => {
  it('starts an incremental run for a push to the tracked branch, and shows when it arrived', async () => {
    const { repository } = await indexedPrivate();
    expect((await fetchRepository(repository.id)).lastPushAt).toBeNull();
    const after = github.push(privateRepo, await archiveOf({ 'src/a.ts': 'export const a = 2;' }));

    const response = await deliver('push', pushPayload(privateRepo, after));

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ data: { outcome: 'processed' } });
    const runs = await runsOf(repository.id);
    // The run reads the branch head itself when it starts.
    expect(runs.at(-1)).toMatchObject({
      type: 'incremental',
      trigger: 'webhook',
      status: 'queued',
    });
    expect(ctx.queue.jobs).toEqual([{ runId: runs.at(-1)?.id, repositoryId: repository.id }]);
    const activity = await ctx.db.activityEvent.findFirstOrThrow({
      where: { repositoryId: repository.id, type: 'push.received' },
    });
    expect(activity.data).toEqual({ headCommitSha: after, runId: runs.at(-1)?.id, started: true });
    expect((await fetchRepository(repository.id)).lastPushAt).toBe(
      activity.createdAt.toISOString(),
    );
  });

  it('starts nothing for another branch, a tag, a deleted branch or an unknown repository', async () => {
    const { repository } = await indexedPrivate();
    const sha = 'c'.repeat(40);

    const responses = [
      await deliver('push', pushPayload(privateRepo, sha, { ref: 'refs/heads/feature' })),
      await deliver('push', pushPayload(privateRepo, sha, { ref: 'refs/tags/v1.0.0' })),
      await deliver('push', pushPayload(privateRepo, ZERO_SHA, { deleted: true })),
      await deliver('push', pushPayload(publicRepo, sha)),
    ];

    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ data: { outcome: 'ignored' } });
    }
    expect(ctx.queue.jobs).toEqual([]);
    expect(await runsOf(repository.id)).toHaveLength(1);
  });

  it('starts nothing for a push of the commit already indexed, but records that it arrived', async () => {
    const { repository, head } = await indexedPrivate();

    const response = await deliver('push', pushPayload(privateRepo, head));

    expect(response.status).toBe(202);
    expect(ctx.queue.jobs).toEqual([]);
    expect((await fetchRepository(repository.id)).lastPushAt).not.toBeNull();
  });

  it('remembers a push during an active run for the follow-up run, without a second job', async () => {
    const { repository } = await indexedPrivate();
    const first = github.push(privateRepo, await archiveOf({ 'src/a.ts': 'export const a = 2;' }));
    const second = github.push(privateRepo, await archiveOf({ 'src/a.ts': 'export const a = 3;' }));

    await deliver('push', pushPayload(privateRepo, first));
    const response = await deliver('push', pushPayload(privateRepo, second));

    expect(response.status).toBe(202);
    expect(ctx.queue.jobs).toHaveLength(1);
    expect((await rowOf(repository.id)).pendingHeadSha).toBe(second);
  });

  it('starts nothing for a repository whose access was revoked', async () => {
    const { repository } = await indexedPrivate();
    await deliver('installation', { action: 'suspend', installation: { id: installation.id } });

    const response = await deliver('push', pushPayload(privateRepo, 'd'.repeat(40)));

    expect(response.body).toEqual({ data: { outcome: 'ignored' } });
    expect(ctx.queue.jobs).toEqual([]);
    expect(await runsOf(repository.id)).toHaveLength(1);
  });
});

describe('POST /webhooks/github: installation', () => {
  it('revokes every repository of an uninstalled installation, from now', async () => {
    const { repository } = await indexedPrivate();
    const before = Date.now();

    const response = await deliver('installation', {
      action: 'deleted',
      installation: { id: installation.id },
    });

    expect(response.status).toBe(202);
    const row = await rowOf(repository.id);
    expect(row.status).toBe('access_revoked');
    expect(row.accessRevokedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(
      await ctx.db.githubInstallation.findUniqueOrThrow({
        where: { installationId: BigInt(installation.id) },
      }),
    ).toMatchObject({ deletedAt: expect.any(Date) as Date });
    const revoked = await ctx.db.activityEvent.findFirstOrThrow({
      where: { repositoryId: repository.id, type: 'repository.access_revoked' },
    });
    expect(revoked.data).toEqual({ reason: 'installation_deleted' });
    expect((await fetchRepository(repository.id)).accessRevokedAt).toBe(
      row.accessRevokedAt?.toISOString(),
    );
  });

  it('revokes on suspension, keeps the moment of revocation, and does not restore on unsuspension', async () => {
    const { repository } = await indexedPrivate();

    await deliver('installation', { action: 'suspend', installation: { id: installation.id } });
    const revokedAt = (await rowOf(repository.id)).accessRevokedAt;
    // A second revocation does not move the start of the grace period.
    await deliver('installation', { action: 'deleted', installation: { id: installation.id } });
    const unsuspended = await deliver('installation', {
      action: 'unsuspend',
      installation: { id: installation.id },
    });

    expect(unsuspended.status).toBe(202);
    const row = await rowOf(repository.id);
    expect(row.status).toBe('access_revoked');
    expect(row.accessRevokedAt).toEqual(revokedAt);
    expect(
      await ctx.db.githubInstallation.findUniqueOrThrow({
        where: { installationId: BigInt(installation.id) },
      }),
    ).toMatchObject({ suspendedAt: null });
    expect(
      await ctx.db.activityEvent.count({
        where: { repositoryId: repository.id, type: 'repository.access_revoked' },
      }),
    ).toBe(1);
  });

  it('ignores an installation CodeAtlas has never seen', async () => {
    const response = await deliver('installation', {
      action: 'deleted',
      installation: { id: 999_999 },
    });

    expect(response.body).toEqual({ data: { outcome: 'ignored' } });
  });
});

describe('POST /webhooks/github: installation_repositories', () => {
  it('revokes the repositories taken out of the selection, and only those', async () => {
    const { repository } = await indexedPrivate();
    const other = await connectRepository(agent, {
      installationId: await installationIdFor(agent, installation),
      githubRepoId: publicRepo.id,
    });

    const response = await deliver('installation_repositories', {
      action: 'removed',
      installation: { id: installation.id },
      repository_selection: 'selected',
      repositories_added: [],
      repositories_removed: [{ id: privateRepo.id, name: privateRepo.name }],
    });

    expect(response.status).toBe(202);
    expect((await rowOf(repository.id)).status).toBe('access_revoked');
    expect((await rowOf(other.id)).status).not.toBe('access_revoked');
  });
});

describe('POST /webhooks/github: repository', () => {
  it('follows a rename', async () => {
    const { repository } = await indexedPrivate();

    const response = await deliver('repository', {
      action: 'renamed',
      repository: {
        ...repositoryPayload(privateRepo),
        name: 'open-plans',
        full_name: 'octocat/open-plans',
        html_url: 'https://github.com/octocat/open-plans',
      },
      changes: { repository: { name: { from: 'secret-plans' } } },
    });

    expect(response.status).toBe(202);
    expect(await fetchRepository(repository.id)).toMatchObject({
      fullName: 'octocat/open-plans',
      htmlUrl: 'https://github.com/octocat/open-plans',
    });
    expect(await rowOf(repository.id)).toMatchObject({ owner: 'octocat', name: 'open-plans' });
  });

  it('follows a change of visibility, and revokes a repository connected by address that turned private', async () => {
    const byAddress = await connectRepository(agent, { url: publicRepo.html_url });
    const { repository: byInstallation } = await indexedPrivate();

    await deliver('repository', {
      action: 'publicized',
      repository: { ...repositoryPayload(privateRepo), private: false },
    });
    await deliver('repository', {
      action: 'privatized',
      repository: { ...repositoryPayload(publicRepo), private: true },
    });

    expect(await rowOf(byInstallation.id)).toMatchObject({ isPrivate: false, status: 'ready' });
    expect(await rowOf(byAddress.id)).toMatchObject({ isPrivate: true, status: 'access_revoked' });
    const revoked = await ctx.db.activityEvent.findFirstOrThrow({
      where: { repositoryId: byAddress.id, type: 'repository.access_revoked' },
    });
    expect(revoked.data).toEqual({ reason: 'repository_privatized' });
  });

  it('refuses a repository object without the expected shape', async () => {
    await indexedPrivate();

    const response = await deliver('repository', {
      action: 'renamed',
      repository: { id: privateRepo.id },
    });

    expect(response.status).toBe(400);
    expect(await ctx.db.webhookDelivery.findMany()).toMatchObject([{ status: 'failed' }]);
  });
});

describe('POST /webhooks/github: logging', () => {
  it('logs IDs, the event and the outcome, never names, paths or commit messages', async () => {
    await indexedPrivate();
    const after = github.push(privateRepo, await archiveOf({ 'src/a.ts': 'export const a = 2;' }));
    logLines.length = 0;

    const response = await deliver('push', pushPayload(privateRepo, after));

    expect(response.status).toBe(202);
    const log = logLines.join('');
    expect(log).toContain('webhook delivery handled');
    expect(log).not.toContain('secret-plans');
    expect(log).not.toContain('TOP-SECRET');
    expect(log).not.toContain(TEST_WEBHOOK_SECRET);
  });
});
