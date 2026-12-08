import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  analysisRunResponseSchema,
  analysisRunsResponseSchema,
  apiErrorSchema,
  architectureDataSchema,
  artifactResponseSchema,
  artifactsResponseSchema,
  type AnalysisRun,
  type ArchitectureData,
  type Artifact,
} from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { archiveOf } from '../../../test/archives.js';
import {
  createTestContext,
  CSRF_HEADERS,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import { createFakeAiProvider } from '../../../test/fakeAi.js';
import {
  createFakeGithub,
  HUBOT,
  OCTOCAT,
  type FakeGithub,
  type FakeInstallation,
  type FakeRepository,
} from '../../../test/fakeGithub.js';
import {
  connectRepository,
  createTestAi,
  createTestOrchestrator,
  installationIdFor,
  REPOSITORIES,
  type Agent,
} from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import type { Ai } from '../../ai/index.js';
import { createAnalysisProcessor } from '../../jobs/processors/analysis.js';
import type { IndexOrchestrator } from '../indexing/orchestrator.js';
import { createGraphService } from '../graph/service.js';
import { recoverInterruptedAnalyses } from './runs.js';

const UNKNOWN_ID = '0193a5c2-7b1e-7c3a-9f00-000000000001';

/** A small monorepo: two applications that share a library, and a README in the root. */
const SNAPSHOT: Record<string, string> = {
  'apps/api/src/server.ts': [
    "import express from 'express';",
    "import { users } from './routes/users';",
    'export const app = express();',
    'export function start() {',
    '  return users();',
    '}',
    '',
  ].join('\n'),
  'apps/api/src/routes/users.ts': [
    "import { query } from '../db/client';",
    "import type { User } from '../../../../packages/shared/src/index';",
    'export function users(): User[] {',
    '  return query();',
    '}',
    '',
  ].join('\n'),
  'apps/api/src/db/client.ts': [
    "import { Pool } from 'pg';",
    'export function query() {',
    '  return new Pool() ? [] : [];',
    '}',
    '',
  ].join('\n'),
  'apps/web/src/main.tsx': [
    "import React from 'react';",
    "import { App } from './App';",
    'export const root = React.createElement(App);',
    '',
  ].join('\n'),
  'apps/web/src/App.tsx': [
    "import React from 'react';",
    "import type { User } from '../../../packages/shared/src/index';",
    'export function App(): User | null {',
    '  return React.useMemo(() => null, []);',
    '}',
    '',
  ].join('\n'),
  'packages/shared/src/index.ts': [
    "import { z } from 'zod';",
    'export const userSchema = z.object({ id: z.string() });',
    'export type User = { id: string };',
    '',
  ].join('\n'),
  'README.md': '# Sample\n',
};

/** What a model might answer for the snapshot's diagram (`n0` is the root's own files). */
const LABELS = {
  narrative: 'Two applications appear to share one library of types.',
  groups: [
    { name: 'Applications', description: 'What users run', nodes: ['n1', 'n2'] },
    { name: 'Libraries', nodes: ['n3'] },
  ],
  nodes: [
    { id: 'n1', label: 'HTTP API', description: 'Serves the users.' },
    { id: 'n2', label: 'Web app' },
    { id: 'n3', label: 'Shared types' },
  ],
};

const provider = createFakeAiProvider();

let ctx: TestContext;
let github: FakeGithub;
let tempRoot: string;
let orchestrator: IndexOrchestrator;
let agent: Agent;
let ai: Ai;

let installation: FakeInstallation;
let repo: FakeRepository;
let privateRepo: FakeRepository;

beforeAll(async () => {
  ctx = await createTestContext({
    fetch: (...args) => github.fetch(...args),
    aiProvider: provider,
  });
  ai = createTestAi(ctx, provider);
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  ctx.queue.jobs.length = 0;
  ctx.analysisQueue.jobs.length = 0;
  ctx.analysisQueue.failEnqueue(false);
  provider.reset();

  github = createFakeGithub();
  repo = github.addRepository({ owner: 'octocat', name: 'sample' });
  privateRepo = github.addRepository({ owner: 'octocat', name: 'secret', private: true });
  installation = github.install({ account: OCTOCAT, repositories: [repo, privateRepo] });

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-analysis-test-'));
  orchestrator = createTestOrchestrator(ctx, github, { tempRoot });
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
});

/** Connects a repository and, unless told not to, indexes the snapshot. Returns its ID. */
async function connect(
  target: FakeRepository = repo,
  options: { index?: boolean } = {},
): Promise<string> {
  github.push(target, await archiveOf(SNAPSHOT));
  const repository = await connectRepository(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: target.id,
  });
  if (options.index !== false) {
    await orchestrator.run(repository.latestRun?.id ?? '', { finalAttempt: true });
  }
  return repository.id;
}

function analysesPath(repositoryId: string): string {
  return `${REPOSITORIES}/${repositoryId}/analyses`;
}

function artifactsPath(repositoryId: string): string {
  return `${REPOSITORIES}/${repositoryId}/artifacts`;
}

function errorOf(response: request.Response) {
  return apiErrorSchema.parse(response.body).error;
}

async function start(repositoryId: string, body: object = { type: 'architecture' }) {
  return agent.post(analysesPath(repositoryId)).set(CSRF_HEADERS).send(body);
}

/** Starts an architecture run, carries it out as the worker would, and returns it. */
async function runArchitecture(
  repositoryId: string,
  options: { pathPrefix?: string; ai?: Ai | null } = {},
): Promise<AnalysisRun> {
  const body =
    options.pathPrefix === undefined
      ? { type: 'architecture' }
      : { type: 'architecture', scope: { pathPrefix: options.pathPrefix } };
  const response = await start(repositoryId, body);
  expect(response.status).toBe(202);
  const job = ctx.analysisQueue.jobs.at(-1);
  if (job === undefined) {
    throw new Error('Nothing was enqueued');
  }
  const processor = createAnalysisProcessor({
    db: ctx.db,
    logger: ctx.logger,
    ai: options.ai === undefined ? ai : options.ai,
    graph: createGraphService({ db: ctx.db }),
  });
  await processor.process(job);
  const run = await agent.get(`${analysesPath(repositoryId)}/${job.runId}`);
  expect(run.status).toBe(200);
  return analysisRunResponseSchema.parse(run.body).data;
}

async function artifactOf(repositoryId: string, run: AnalysisRun): Promise<Artifact> {
  const response = await agent.get(`${artifactsPath(repositoryId)}/${run.artifactId ?? ''}`);
  expect(response.status).toBe(200);
  return artifactResponseSchema.parse(response.body).data;
}

function diagramOf(artifact: Artifact): ArchitectureData {
  return architectureDataSchema.parse(artifact.data);
}

describe('POST /repositories/:id/analyses', () => {
  it('queues an architecture run of the whole repository', async () => {
    const repositoryId = await connect();
    const response = await start(repositoryId);

    expect(response.status).toBe(202);
    const run = analysisRunResponseSchema.parse(response.body).data;
    expect(run).toMatchObject({
      type: 'architecture',
      scope: null,
      status: 'queued',
      artifactId: null,
      errorCode: null,
    });
    expect(ctx.analysisQueue.jobs).toEqual([{ runId: run.id, repositoryId }]);
  });

  it('hands back the active run of the same directory instead of starting another', async () => {
    const repositoryId = await connect();
    const first = await start(repositoryId, {
      type: 'architecture',
      scope: { pathPrefix: '/apps/' },
    });
    const second = await start(repositoryId, {
      type: 'architecture',
      scope: { pathPrefix: 'apps' },
    });

    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(analysisRunResponseSchema.parse(second.body).data).toMatchObject({
      id: analysisRunResponseSchema.parse(first.body).data.id,
      scope: { pathPrefix: 'apps' },
    });
    expect(ctx.analysisQueue.jobs).toHaveLength(1);
  });

  it('refuses a run of another directory while one is active', async () => {
    const repositoryId = await connect();
    await start(repositoryId);
    const other = await start(repositoryId, {
      type: 'architecture',
      scope: { pathPrefix: 'apps' },
    });

    expect(other.status).toBe(409);
    expect(errorOf(other).code).toBe('CONFLICT');
  });

  it('answers 422 for analyses that do not exist yet, and 400 for others', async () => {
    const repositoryId = await connect();

    const findings = await start(repositoryId, { type: 'findings_scan' });
    expect(findings.status).toBe(422);
    expect(errorOf(findings).code).toBe('UNSUPPORTED');

    for (const body of [
      { type: 'pr_analysis' },
      { type: 'architecture', scope: { pathPrefix: 'apps/../..' } },
      { type: 'architecture', extra: true },
      {},
    ]) {
      const response = await start(repositoryId, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(ctx.analysisQueue.jobs).toHaveLength(0);
  });

  it('answers 409 for a repository that has not been indexed', async () => {
    const repositoryId = await connect(repo, { index: false });
    const response = await start(repositoryId);

    expect(response.status).toBe(409);
    expect(errorOf(response).code).toBe('REPOSITORY_NOT_READY');
  });

  it('records the run as failed when the worker cannot be reached', async () => {
    const repositoryId = await connect();
    ctx.analysisQueue.failEnqueue(true);
    const response = await start(repositoryId);

    expect(response.status).toBe(503);
    const runs = analysisRunsResponseSchema.parse(
      (await agent.get(analysesPath(repositoryId))).body,
    ).data;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'failed', errorCode: 'QUEUE_UNAVAILABLE' });
  });

  it('allows ten starts an hour for a repository', async () => {
    const repositoryId = await connect();
    for (let count = 0; count < 10; count += 1) {
      expect((await start(repositoryId)).status).toBeLessThan(300);
    }
    const refused = await start(repositoryId);
    expect(refused.status).toBe(429);
    expect(errorOf(refused).code).toBe('RATE_LIMITED');
  });

  it('asks GitHub again first, and revokes a repository the user can no longer read', async () => {
    github.grant(HUBOT, privateRepo);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const repository = await connectRepository(hubot.agent, {
      installationId: await installationIdFor(hubot.agent, installation),
      githubRepoId: privateRepo.id,
    });
    github.revoke(HUBOT, privateRepo);

    const response = await hubot.agent
      .post(analysesPath(repository.id))
      .set(CSRF_HEADERS)
      .send({ type: 'architecture' });

    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect(
      (await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } })).status,
    ).toBe('access_revoked');
    expect(ctx.analysisQueue.jobs).toHaveLength(0);
  });

  it('stores the visibility GitHub reports, so a repository made private needs consent', async () => {
    const repositoryId = await connect();
    github.setVisibility(repo, 'private');
    provider.answer = JSON.stringify(LABELS);

    const run = await runArchitecture(repositoryId);
    expect(
      (await ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } })).isPrivate,
    ).toBe(true);
    expect(diagramOf(await artifactOf(repositoryId, run)).labelling).toBe('no_consent');
    expect(provider.generateCalls).toHaveLength(0);
  });

  it('answers 403 for a repository whose access was revoked', async () => {
    const repositoryId = await connect();
    await ctx.db.repository.update({
      where: { id: repositoryId },
      data: { status: 'access_revoked', accessRevokedAt: new Date() },
    });

    const response = await start(repositoryId);
    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect((await agent.get(artifactsPath(repositoryId))).status).toBe(403);
  });
});

describe('architecture runs', () => {
  it('draws every directory and import of the graph, unlabelled, without an AI key', async () => {
    const repositoryId = await connect();
    const run = await runArchitecture(repositoryId, { ai: null });

    expect(run).toMatchObject({ status: 'completed', progressDone: 3, progressTotal: 3 });
    expect(run.artifactId).not.toBeNull();
    const artifact = await artifactOf(repositoryId, run);
    expect(artifact).toMatchObject({
      type: 'architecture_diagram',
      scopeKey: '',
      title: 'Architecture of octocat/sample',
      format: 'mermaid',
      status: 'ready',
      stale: false,
      model: null,
    });
    expect(artifact.commitSha).toBe(run.commitSha);

    const diagram = diagramOf(artifact);
    expect(diagram.labelling).toBe('no_ai');
    expect(diagram.depth).toBe(2);
    expect(diagram.nodes.map((node) => [node.key, node.path, node.label, node.fileCount])).toEqual([
      ['n0', '', '(files in the root)', 1],
      ['n1', 'apps/api', 'apps/api', 3],
      ['n2', 'apps/web', 'apps/web', 2],
      ['n3', 'packages/shared', 'packages/shared', 1],
    ]);
    expect(diagram.edges).toEqual([
      { source: 'apps/api', target: 'packages/shared', weight: 1 },
      { source: 'apps/web', target: 'packages/shared', weight: 1 },
    ]);
    expect(diagram.externalPackages).toEqual([
      { name: 'react', imports: 2, files: 2 },
      { name: 'express', imports: 1, files: 1 },
      { name: 'pg', imports: 1, files: 1 },
      { name: 'zod', imports: 1, files: 1 },
    ]);
    expect(diagram.narrative).toBeNull();
    expect(artifact.content).toBe(
      [
        'flowchart LR',
        '  n0["(files in the root)"]',
        '  n1["apps/api"]',
        '  n2["apps/web"]',
        '  n3["packages/shared"]',
        '  n1 --> n3',
        '  n2 --> n3',
        '',
      ].join('\n'),
    );

    const activity = await ctx.db.activityEvent.findMany({
      where: { repositoryId, type: 'analysis.completed' },
    });
    expect(activity).toHaveLength(1);
    expect(activity[0]?.data).toMatchObject({ runId: run.id, labelling: 'no_ai', reused: false });
  });

  it('names the parts with one call that sees names and counts, never code', async () => {
    const repositoryId = await connect();
    provider.answer = JSON.stringify(LABELS);
    const run = await runArchitecture(repositoryId);

    expect(provider.generateCalls).toHaveLength(1);
    const call = provider.generateCalls[0];
    expect(call?.system).toContain('Refer to directories only by the ids');
    expect(call?.responseJsonSchema).toBeDefined();
    expect(call?.prompt).toContain('n1 path="apps/api" files=3');
    expect(call?.prompt).toContain('n1 -> n3 (1 import statements)');
    for (const code of ['createElement', 'export function', 'useMemo']) {
      expect(call?.prompt).not.toContain(code);
    }

    const artifact = await artifactOf(repositoryId, run);
    const diagram = diagramOf(artifact);
    expect(diagram.labelling).toBe('labelled');
    expect(diagram.narrative).toBe(LABELS.narrative);
    expect(diagram.nodes.map((node) => node.label)).toEqual([
      '(files in the root)',
      'HTTP API (apps/api)',
      'Web app (apps/web)',
      'Shared types (packages/shared)',
    ]);
    expect(diagram.groups.map((group) => [group.key, group.name, group.nodes])).toEqual([
      ['g0', 'Applications', ['apps/api', 'apps/web']],
      ['g1', 'Libraries', ['packages/shared']],
    ]);
    expect(artifact.model).toBe(ctx.env.GEMINI_MODEL_FAST);
    expect(artifact.content).toContain(
      '  subgraph g0["Applications"]\n    n1["HTTP API (apps/api)"]',
    );

    const usage = await ctx.db.aiUsage.findMany({ where: { feature: 'architecture' } });
    expect(usage).toHaveLength(1);
    expect(usage[0]?.repositoryId).toBe(repositoryId);
  });

  it('reuses the names when the structure has not changed, without calling the AI', async () => {
    const repositoryId = await connect();
    provider.answer = JSON.stringify(LABELS);
    const first = await runArchitecture(repositoryId);
    const second = await runArchitecture(repositoryId);

    expect(provider.generateCalls).toHaveLength(1);
    expect(second.artifactId).toBe(first.artifactId);
    const diagram = diagramOf(await artifactOf(repositoryId, second));
    expect(diagram.labelling).toBe('labelled');
    expect(diagram.nodes[1]?.label).toBe('HTTP API (apps/api)');
    const activity = await ctx.db.activityEvent.findMany({
      where: { repositoryId, type: 'analysis.completed' },
      orderBy: { createdAt: 'asc' },
    });
    expect(activity.map((event) => (event.data as { reused: boolean }).reused)).toEqual([
      false,
      true,
    ]);
  });

  it('asks again once when the answer does not fit the diagram', async () => {
    const repositoryId = await connect();
    provider.answers = [
      JSON.stringify({ ...LABELS, nodes: [{ id: 'n7', label: 'Invented' }] }),
      JSON.stringify(LABELS),
    ];
    const run = await runArchitecture(repositoryId);

    expect(provider.generateCalls).toHaveLength(2);
    expect(provider.generateCalls[1]?.prompt).toContain(
      'Your previous answer could not be used: a label names a directory id that is not in the list.',
    );
    expect(diagramOf(await artifactOf(repositoryId, run)).labelling).toBe('labelled');
  });

  it('draws the diagram unlabelled when the answer does not fit twice', async () => {
    const repositoryId = await connect();
    provider.answers = [
      'not json at all',
      JSON.stringify({ ...LABELS, groups: [{ name: 'Ghosts', nodes: ['n4'] }] }),
    ];
    const run = await runArchitecture(repositoryId);

    expect(provider.generateCalls).toHaveLength(2);
    expect(run.status).toBe('completed');
    const diagram = diagramOf(await artifactOf(repositoryId, run));
    expect(diagram.labelling).toBe('invalid_output');
    expect(diagram.groups).toEqual([]);
    expect(diagram.nodes).toHaveLength(4);
  });

  it('draws the diagram unlabelled when the quota is used up, and then sends nothing', async () => {
    const repositoryId = await connect();
    provider.fail('rate_limited', { daily: true });
    const first = await runArchitecture(repositoryId);

    expect(first.status).toBe('completed');
    expect(diagramOf(await artifactOf(repositoryId, first)).labelling).toBe('quota_exhausted');
    expect(provider.generateCalls).toHaveLength(1);

    // The service's refusal blocks the role: the next run does not even try.
    const second = await runArchitecture(repositoryId);
    expect(diagramOf(await artifactOf(repositoryId, second)).labelling).toBe('quota_exhausted');
    expect(provider.generateCalls).toHaveLength(1);
  });

  it('sends nothing about a private repository without the acknowledgement', async () => {
    const repositoryId = await connect(privateRepo);
    provider.answer = JSON.stringify(LABELS);
    const run = await runArchitecture(repositoryId);

    expect(provider.generateCalls).toHaveLength(0);
    expect(diagramOf(await artifactOf(repositoryId, run)).labelling).toBe('no_consent');

    await ctx.db.repository.update({
      where: { id: repositoryId },
      data: { aiProcessingAckAt: new Date() },
    });
    const acknowledged = await runArchitecture(repositoryId);
    expect(provider.generateCalls).toHaveLength(1);
    expect(diagramOf(await artifactOf(repositoryId, acknowledged)).labelling).toBe('labelled');
  });

  it('draws one directory at a time, as its own artifact', async () => {
    const repositoryId = await connect();
    await runArchitecture(repositoryId, { ai: null });
    const run = await runArchitecture(repositoryId, { pathPrefix: 'apps/api', ai: null });

    expect(run.scope).toEqual({ pathPrefix: 'apps/api' });
    const artifact = await artifactOf(repositoryId, run);
    expect(artifact).toMatchObject({
      scopeKey: 'apps/api',
      title: 'Architecture of octocat/sample: apps/api',
    });
    const diagram = diagramOf(artifact);
    expect(diagram.nodes.map((node) => [node.path, node.label])).toEqual([
      ['apps/api/src', 'src'],
      ['apps/api/src/db', 'src/db'],
      ['apps/api/src/routes', 'src/routes'],
    ]);
    expect(diagram.edges).toEqual([
      { source: 'apps/api/src', target: 'apps/api/src/routes', weight: 1 },
      { source: 'apps/api/src/routes', target: 'apps/api/src/db', weight: 1 },
    ]);
    expect(diagram.externalPackages.map((entry) => entry.name)).toEqual(['express', 'pg']);

    const listed = artifactsResponseSchema.parse(
      (await agent.get(artifactsPath(repositoryId)).query({ scopeKey: 'apps/api' })).body,
    ).data;
    expect(listed.map((entry) => entry.id)).toEqual([artifact.id]);
    const all = artifactsResponseSchema.parse(
      (await agent.get(artifactsPath(repositoryId)).query({ type: 'architecture_diagram' })).body,
    ).data;
    expect(all.map((entry) => entry.scopeKey).sort()).toEqual(['', 'apps/api']);
    expect(all[0]).not.toHaveProperty('content');
  });

  it('marks an artifact stale once the repository is indexed at another commit', async () => {
    const repositoryId = await connect();
    const run = await runArchitecture(repositoryId, { ai: null });
    await ctx.db.repository.update({
      where: { id: repositoryId },
      data: { indexedCommitSha: 'f'.repeat(40) },
    });

    expect((await artifactOf(repositoryId, run)).stale).toBe(true);
  });

  it('fails a run whose repository has lost its index, and ignores a run already ended', async () => {
    const repositoryId = await connect();
    const response = await start(repositoryId);
    const run = analysisRunResponseSchema.parse(response.body).data;
    await ctx.db.repository.update({
      where: { id: repositoryId },
      data: { indexedCommitSha: null },
    });
    const processor = createAnalysisProcessor({
      db: ctx.db,
      logger: ctx.logger,
      ai,
      graph: createGraphService({ db: ctx.db }),
    });

    await processor.process({ runId: run.id, repositoryId });
    const failed = await ctx.db.analysisRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'REPOSITORY_NOT_READY' });

    await processor.process({ runId: run.id, repositoryId });
    expect(await ctx.db.analysisRun.findUniqueOrThrow({ where: { id: run.id } })).toEqual(failed);
    expect(await ctx.db.aiArtifact.count()).toBe(0);
  });

  it('ends, at worker start, runs that have no job left', async () => {
    const repositoryId = await connect();
    const response = await start(repositoryId);
    const run = analysisRunResponseSchema.parse(response.body).data;

    const ended = await recoverInterruptedAnalyses({
      db: ctx.db,
      queue: { isPending: () => Promise.resolve(false) },
      logger: ctx.logger,
    });
    expect(ended).toBe(1);
    expect(await ctx.db.analysisRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: 'failed',
      errorCode: 'INTERRUPTED',
    });
  });
});

describe('analysis and artifact reads', () => {
  it('lists runs newest first, by type, a page at a time', async () => {
    const repositoryId = await connect();
    const first = await runArchitecture(repositoryId, { ai: null });
    const second = await runArchitecture(repositoryId, { ai: null });

    const page = analysisRunsResponseSchema.parse(
      (await agent.get(analysesPath(repositoryId)).query({ type: 'architecture', limit: 1 })).body,
    );
    expect(page.data.map((run) => run.id)).toEqual([second.id]);
    const next = analysisRunsResponseSchema.parse(
      (
        await agent
          .get(analysesPath(repositoryId))
          .query({ limit: 1, cursor: page.meta.nextCursor ?? '' })
      ).body,
    );
    expect(next.data.map((run) => run.id)).toEqual([first.id]);
    expect(next.meta.nextCursor).toBeNull();
  });

  it('answers 404 for an unknown run or artifact', async () => {
    const repositoryId = await connect();
    expect((await agent.get(`${analysesPath(repositoryId)}/${UNKNOWN_ID}`)).status).toBe(404);
    expect((await agent.get(`${artifactsPath(repositoryId)}/${UNKNOWN_ID}`)).status).toBe(404);
  });

  it('answers 404 to another user for every route, even with a real run and artifact', async () => {
    const repositoryId = await connect();
    const run = await runArchitecture(repositoryId, { ai: null });
    const stranger = await signIn(ctx.app, github, { user: HUBOT });

    const responses = await Promise.all([
      stranger.agent
        .post(analysesPath(repositoryId))
        .set(CSRF_HEADERS)
        .send({ type: 'architecture' }),
      stranger.agent.get(analysesPath(repositoryId)),
      stranger.agent.get(`${analysesPath(repositoryId)}/${run.id}`),
      stranger.agent.get(artifactsPath(repositoryId)),
      stranger.agent.get(`${artifactsPath(repositoryId)}/${run.artifactId ?? ''}`),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(errorOf(response).code).toBe('NOT_FOUND');
    }
  });

  it('finds a run or an artifact only through its own repository', async () => {
    const repositoryId = await connect();
    const otherId = await connect(privateRepo);
    const run = await runArchitecture(repositoryId, { ai: null });

    expect((await agent.get(`${analysesPath(otherId)}/${run.id}`)).status).toBe(404);
    expect((await agent.get(`${artifactsPath(otherId)}/${run.artifactId ?? ''}`)).status).toBe(404);
  });
});
