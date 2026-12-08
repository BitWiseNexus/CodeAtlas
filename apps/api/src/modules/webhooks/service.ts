import type { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';
import type { Logger } from '../../lib/logger.js';
import { parseRepositoryInfo } from '../github/index.js';
import type { IndexingService } from '../indexing/service.js';
import { revokeAccess } from '../repositories/access.js';
import {
  deliveryContextSchema,
  installationEventSchema,
  installationRepositoriesEventSchema,
  pushEventSchema,
  repositoryEventSchema,
} from './events.js';

/**
 * A delivery that was claimed but never finished (the process died while handling it) may
 * be taken again by GitHub's redelivery after this long.
 */
const STALE_CLAIM_MS = 60_000;
const BRANCH_REF_PREFIX = 'refs/heads/';

export interface WebhookDelivery {
  /** `X-GitHub-Delivery`. */
  deliveryId: string;
  /** `X-GitHub-Event`. */
  event: string;
  /** The parsed JSON body. Its signature has been checked. */
  payload: unknown;
}

/** What came of a delivery: handled, not relevant to CodeAtlas, or seen before. */
export type WebhookOutcome = 'processed' | 'ignored' | 'duplicate';

/** The payload of an event CodeAtlas handles did not have the expected shape. */
export class WebhookPayloadError extends Error {
  constructor() {
    super('The webhook payload did not have the expected shape');
    this.name = 'WebhookPayloadError';
  }
}

export interface WebhookServiceDependencies {
  db: Db;
  logger: Logger;
  indexing: Pick<IndexingService, 'startRun'>;
}

export interface WebhookService {
  /**
   * Records the delivery and acts on it. A delivery seen before is not acted on again,
   * unless its earlier handling failed. Throws `WebhookPayloadError` for a malformed
   * payload of a handled event; other errors are failures of CodeAtlas.
   */
  receive(delivery: WebhookDelivery): Promise<WebhookOutcome>;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function parse<T extends z.ZodType>(schema: T, payload: unknown): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new WebhookPayloadError();
  }
  return result.data;
}

export function createWebhookService(deps: WebhookServiceDependencies): WebhookService {
  const { db, logger, indexing } = deps;

  /**
   * Takes the delivery for this process: a new row, or a row whose earlier handling failed
   * or was abandoned. `false` means it was handled already (GitHub redelivers with the
   * same ID) or is being handled right now.
   */
  async function claim(delivery: WebhookDelivery, context: ReturnType<typeof contextOf>) {
    try {
      await db.webhookDelivery.create({
        data: {
          deliveryId: delivery.deliveryId,
          event: delivery.event,
          status: 'received',
          ...context,
        },
      });
      return true;
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
    }
    const retaken = await db.webhookDelivery.updateMany({
      where: {
        deliveryId: delivery.deliveryId,
        OR: [
          { status: 'failed' },
          { status: 'received', receivedAt: { lt: new Date(Date.now() - STALE_CLAIM_MS) } },
        ],
      },
      data: { status: 'received', errorMessage: null, processedAt: null },
    });
    return retaken.count > 0;
  }

  function contextOf(payload: unknown) {
    const parsed = deliveryContextSchema.safeParse(payload);
    const context = parsed.success ? parsed.data : {};
    return {
      action: context.action ?? null,
      installationId: context.installation === undefined ? null : BigInt(context.installation.id),
      githubRepoId: context.repository === undefined ? null : BigInt(context.repository.id),
    };
  }

  /** A push to a tracked branch brings every connected copy of the repository up to it. */
  async function onPush(payload: unknown): Promise<'processed' | 'ignored'> {
    const push = parse(pushEventSchema, payload);
    // Tags, and a branch being deleted, change nothing that is indexed.
    if (!push.ref.startsWith(BRANCH_REF_PREFIX) || push.deleted) {
      return 'ignored';
    }
    const branch = push.ref.slice(BRANCH_REF_PREFIX.length);
    const repositories = await db.repository.findMany({
      where: {
        githubRepoId: BigInt(push.repository.id),
        trackedBranch: branch,
        status: { notIn: ['access_revoked', 'deleting'] },
      },
    });
    if (repositories.length === 0) {
      return 'ignored';
    }
    for (const repository of repositories) {
      let runId: string | null = null;
      let started = false;
      if (repository.indexedCommitSha !== push.after) {
        // A run already under way remembers the commit and a follow-up takes it up.
        const result = await indexing.startRun(repository, 'webhook', {
          mode: 'incremental',
          headSha: push.after,
        });
        runId = result.run.id;
        started = result.started;
      }
      // Recorded even when already up to date: the repository page shows when the last
      // push arrived, which tells the owner that webhooks reach CodeAtlas.
      await recordActivity(db, {
        repositoryId: repository.id,
        type: 'push.received',
        data: { headCommitSha: push.after, runId, started },
      });
    }
    return 'processed';
  }

  /** Uninstalling or suspending the app ends CodeAtlas's access to every repository it covered. */
  async function onInstallation(payload: unknown): Promise<'processed' | 'ignored'> {
    const event = parse(installationEventSchema, payload);
    if (!['deleted', 'suspend', 'unsuspend'].includes(event.action)) {
      return 'ignored';
    }
    const installation = await db.githubInstallation.findUnique({
      where: { installationId: BigInt(event.installation.id) },
      select: { id: true },
    });
    if (installation === null) {
      return 'ignored';
    }
    const now = new Date();
    if (event.action === 'unsuspend') {
      // Access is not given back here: the owner's own token decides that, when they
      // press "Check access again" (ADR-025).
      await db.githubInstallation.update({
        where: { id: installation.id },
        data: { suspendedAt: null },
      });
      return 'processed';
    }
    await db.githubInstallation.update({
      where: { id: installation.id },
      data: event.action === 'deleted' ? { deletedAt: now } : { suspendedAt: now },
    });
    const covered = await db.repository.findMany({
      where: { installationId: installation.id },
      select: { id: true },
    });
    await revokeAccess(
      db,
      logger,
      covered.map((repository) => repository.id),
      event.action === 'deleted' ? 'installation_deleted' : 'installation_suspended',
    );
    return 'processed';
  }

  /** A repository taken out of the installation's selection can no longer be read. */
  async function onInstallationRepositories(payload: unknown): Promise<'processed' | 'ignored'> {
    const event = parse(installationRepositoriesEventSchema, payload);
    if (event.action !== 'removed' || event.repositories_removed.length === 0) {
      return 'ignored';
    }
    const installation = await db.githubInstallation.findUnique({
      where: { installationId: BigInt(event.installation.id) },
      select: { id: true },
    });
    if (installation === null) {
      return 'ignored';
    }
    const removed = await db.repository.findMany({
      where: {
        installationId: installation.id,
        githubRepoId: { in: event.repositories_removed.map((item) => BigInt(item.id)) },
      },
      select: { id: true },
    });
    await revokeAccess(
      db,
      logger,
      removed.map((repository) => repository.id),
      'repository_removed',
    );
    return removed.length === 0 ? 'ignored' : 'processed';
  }

  /** Names and visibility follow GitHub; a repository connected by address may not turn private. */
  async function onRepository(payload: unknown): Promise<'processed' | 'ignored'> {
    const event = parse(repositoryEventSchema, payload);
    if (!['renamed', 'transferred', 'privatized', 'publicized'].includes(event.action)) {
      return 'ignored';
    }
    const info = parseRepositoryInfo(event.repository);
    if (info === null) {
      throw new WebhookPayloadError();
    }
    const connected = await db.repository.findMany({
      where: { githubRepoId: info.githubRepoId },
      select: { id: true, installationId: true, isPrivate: true },
    });
    if (connected.length === 0) {
      return 'ignored';
    }
    const ids = connected.map((repository) => repository.id);

    if (event.action === 'renamed' || event.action === 'transferred') {
      await db.repository.updateMany({
        where: { id: { in: ids } },
        data: {
          owner: info.owner,
          name: info.name,
          fullName: info.fullName,
          ...(info.htmlUrl === null ? {} : { htmlUrl: info.htmlUrl }),
        },
      });
      return 'processed';
    }

    const isPrivate = event.action === 'privatized';
    await db.repository.updateMany({ where: { id: { in: ids } }, data: { isPrivate } });
    for (const repository of connected) {
      if (repository.isPrivate !== isPrivate) {
        // From here on a private repository needs the acknowledgement before any of its
        // code is sent to Gemini (`allowsAiProcessing`).
        logger.info({ repositoryId: repository.id, isPrivate }, 'repository visibility changed');
      }
    }
    if (isPrivate) {
      // Connected by address, it was readable because it was public.
      await revokeAccess(
        db,
        logger,
        connected.filter((repository) => repository.installationId === null).map((r) => r.id),
        'repository_privatized',
      );
    }
    return 'processed';
  }

  async function handle(delivery: WebhookDelivery): Promise<'processed' | 'ignored'> {
    switch (delivery.event) {
      case 'push':
        return onPush(delivery.payload);
      case 'installation':
        return onInstallation(delivery.payload);
      case 'installation_repositories':
        return onInstallationRepositories(delivery.payload);
      case 'repository':
        return onRepository(delivery.payload);
      default:
        // `ping`, `pull_request` (Phase 15) and anything else are acknowledged only.
        return 'ignored';
    }
  }

  async function finish(
    deliveryId: string,
    status: 'processed' | 'ignored' | 'failed',
    errorMessage: string | null = null,
  ): Promise<void> {
    await db.webhookDelivery.update({
      where: { deliveryId },
      data: { status, errorMessage, processedAt: new Date() },
    });
  }

  return {
    async receive(delivery) {
      const context = contextOf(delivery.payload);
      if (!(await claim(delivery, context))) {
        logger.info(
          { deliveryId: delivery.deliveryId, event: delivery.event },
          'webhook delivery already handled',
        );
        return 'duplicate';
      }

      let outcome: 'processed' | 'ignored';
      try {
        outcome = await handle(delivery);
      } catch (error) {
        const malformed = error instanceof WebhookPayloadError;
        await finish(
          delivery.deliveryId,
          'failed',
          malformed ? 'The payload did not have the expected shape' : 'Handling the event failed',
        ).catch(() => undefined);
        // IDs, the event and the outcome only: never the payload, names or paths.
        logger.warn(
          {
            deliveryId: delivery.deliveryId,
            event: delivery.event,
            action: context.action,
            reason: malformed
              ? 'malformed payload'
              : error instanceof Error
                ? error.name
                : 'unknown',
          },
          'webhook delivery failed',
        );
        throw error;
      }

      await finish(delivery.deliveryId, outcome);
      logger.info(
        { deliveryId: delivery.deliveryId, event: delivery.event, action: context.action, outcome },
        'webhook delivery handled',
      );
      return outcome;
    },
  };
}
