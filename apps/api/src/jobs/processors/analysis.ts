import type { LabellingOutcome } from '@codeatlas/shared';
import { allowsAiProcessing } from '../../ai/consent.js';
import { AiCallError, AiQuotaError, type Ai } from '../../ai/index.js';
import type { Repository as RepositoryRecord } from '../../generated/prisma/client.js';
import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';
import type { Logger } from '../../lib/logger.js';
import {
  aggregateArchitecture,
  drawArchitecture,
  labelInputHash,
  storedLabels,
  type ArchitectureInput,
} from '../../modules/analysis/architecture.js';
import {
  LABELLING_SETTINGS,
  LABELLING_SYSTEM_INSTRUCTION,
  buildLabellingPrompt,
  labellingResponseSchema,
  parseLabels,
  repairNote,
  type DiagramLabels,
} from '../../modules/analysis/prompts.js';
import { failAnalysisRun, scopeOf, type AnalysisRunRecord } from '../../modules/analysis/runs.js';
import type { GraphService } from '../../modules/graph/service.js';
import type { IndexJob } from '../queues.js';

/** Steps of an architecture run, for its progress: read the graph, name it, store it. */
const ARCHITECTURE_STEPS = 3;
/** Calls the labelling may need: one, and one more if its answer cannot be used. */
const LABELLING_ATTEMPTS = 2;

/** Thrown inside the storing transaction when the run was ended elsewhere meanwhile. */
class RunNoLongerActive extends Error {}

interface Labelling {
  labels: DiagramLabels | null;
  outcome: LabellingOutcome;
  model: string | null;
}

export interface AnalysisProcessorDependencies {
  db: Db;
  logger: Logger;
  /** `null` when this server has no AI key: diagrams are then drawn unlabelled. */
  ai: Ai | null;
  graph: Pick<GraphService, 'getGraph' | 'getExternalPackages'>;
}

export interface AnalysisProcessor {
  /** Carries out the run and ends it, completed or failed. Never throws. */
  process(job: IndexJob): Promise<void>;
}

export function createAnalysisProcessor(deps: AnalysisProcessorDependencies): AnalysisProcessor {
  const { db, logger, ai, graph } = deps;

  async function step(runId: string, done: number, extra: { commitSha?: string } = {}) {
    await db.analysisRun.updateMany({
      where: { id: runId, status: 'running' },
      data: { progressDone: done, ...extra },
    });
  }

  /**
   * Asks the model to name the diagram's parts. Never fails the run: whatever goes wrong,
   * the diagram is drawn from the graph alone and says why (ADR-012).
   */
  async function label(
    run: AnalysisRunRecord,
    repository: RepositoryRecord,
    input: ArchitectureInput,
  ): Promise<Labelling> {
    const unlabelled = (outcome: LabellingOutcome): Labelling => ({
      labels: null,
      outcome,
      model: null,
    });
    if (input.nodes.length < 2) {
      return unlabelled('not_needed');
    }
    if (ai === null) {
      return unlabelled('no_ai');
    }
    if (!allowsAiProcessing(repository)) {
      return unlabelled('no_consent');
    }

    const context = {
      feature: 'architecture' as const,
      priority: 'background' as const,
      userId: run.requestedBy,
      repositoryId: repository.id,
    };
    try {
      if (!(await ai.canAfford('fast', 1, 'background'))) {
        return unlabelled('quota_exhausted');
      }
      const prompt = buildLabellingPrompt(input, `${repository.owner}/${repository.name}`);
      let note = '';
      for (let attempt = 1; attempt <= LABELLING_ATTEMPTS; attempt += 1) {
        const result = await ai.generate(
          {
            role: 'fast',
            system: LABELLING_SYSTEM_INSTRUCTION,
            prompt: `${prompt}${note}`,
            ...LABELLING_SETTINGS,
            responseJsonSchema: labellingResponseSchema(input.nodes.length),
          },
          context,
        );
        const check = parseLabels(result.text, input.nodes.length);
        if (check.ok) {
          return { labels: check.labels, outcome: 'labelled', model: result.model };
        }
        // The reason is CodeAtlas's own wording; the answer itself is never logged.
        logger.warn({ runId: run.id, attempt, reason: check.reason }, 'labels rejected');
        note = repairNote(check.reason);
      }
      return unlabelled('invalid_output');
    } catch (error) {
      if (error instanceof AiQuotaError) {
        return unlabelled('quota_exhausted');
      }
      if (!(error instanceof AiCallError)) {
        // Redis unreachable for the budget, say: still not a reason to draw nothing.
        logger.warn(
          { runId: run.id, reason: error instanceof Error ? error.name : 'unknown' },
          'labelling failed unexpectedly',
        );
      }
      return unlabelled('unavailable');
    }
  }

  async function architecture(run: AnalysisRunRecord): Promise<void> {
    const repository = await db.repository.findUnique({ where: { id: run.repositoryId } });
    if (repository === null) {
      // Disconnected meanwhile; the run went with it.
      return;
    }
    const commitSha = repository.indexedCommitSha;
    if (commitSha === null) {
      await failAnalysisRun(db, run.id, 'REPOSITORY_NOT_READY');
      return;
    }
    const pathPrefix = scopeOf(run)?.pathPrefix ?? '';
    await step(run.id, 0, { commitSha });

    const input = await aggregateArchitecture(graph, repository.id, pathPrefix);
    const inputHash = labelInputHash(input);
    await step(run.id, 1);

    const key = {
      repositoryId: repository.id,
      type: 'architecture_diagram' as const,
      scopeKey: pathPrefix,
    };
    const existing = await db.aiArtifact.findUnique({
      where: { repositoryId_type_scopeKey: key },
      select: { inputHash: true, data: true, model: true },
    });
    // The same structure was named before: its names are reused and nothing is sent.
    const reused = existing?.inputHash === inputHash ? storedLabels(existing.data, input) : null;
    const labelling: Labelling =
      reused === null
        ? await label(run, repository, input)
        : { labels: reused, outcome: 'labelled', model: existing?.model ?? null };
    await step(run.id, 2);

    const { data, mermaid } = drawArchitecture(input, labelling.labels, labelling.outcome);
    const title =
      pathPrefix === ''
        ? `Architecture of ${repository.owner}/${repository.name}`
        : `Architecture of ${repository.owner}/${repository.name}: ${pathPrefix}`;
    const fields = {
      analysisRunId: run.id,
      title,
      format: 'mermaid',
      content: mermaid,
      data,
      status: 'ready' as const,
      commitSha,
      // Only labels worth reusing are remembered; anything else is tried again next time.
      inputHash: labelling.outcome === 'labelled' ? inputHash : null,
      model: labelling.model,
    };

    try {
      await db.$transaction(async (tx) => {
        const artifact = await tx.aiArtifact.upsert({
          where: { repositoryId_type_scopeKey: key },
          create: { ...key, ...fields },
          update: fields,
          select: { id: true },
        });
        const ended = await tx.analysisRun.updateMany({
          where: { id: run.id, status: 'running' },
          data: { status: 'completed', progressDone: ARCHITECTURE_STEPS, finishedAt: new Date() },
        });
        if (ended.count === 0) {
          throw new RunNoLongerActive();
        }
        await recordActivity(tx, {
          repositoryId: repository.id,
          userId: run.requestedBy,
          type: 'analysis.completed',
          data: {
            runId: run.id,
            analysisType: run.type,
            artifactId: artifact.id,
            labelling: labelling.outcome,
            reused: reused !== null,
          },
        });
      });
    } catch (error) {
      if (error instanceof RunNoLongerActive) {
        logger.info({ runId: run.id }, 'analysis run ended elsewhere; its result was dropped');
        return;
      }
      throw error;
    }
    logger.info(
      {
        runId: run.id,
        repositoryId: repository.id,
        nodes: input.nodes.length,
        edges: input.edges.length,
        labelling: labelling.outcome,
        reused: reused !== null,
      },
      'architecture diagram stored',
    );
  }

  return {
    async process({ runId, repositoryId }) {
      // Taken again if it was already running: a worker that died left it so, and the
      // queue hands its job to the next one.
      const claimed = await db.analysisRun.updateManyAndReturn({
        where: { id: runId, repositoryId, status: { in: ['queued', 'running'] } },
        data: {
          status: 'running',
          startedAt: new Date(),
          progressDone: 0,
          progressTotal: ARCHITECTURE_STEPS,
        },
      });
      const run = claimed[0];
      if (run === undefined) {
        return;
      }
      try {
        if (run.type !== 'architecture') {
          // Nothing else is enqueued yet; a run of another type cannot be carried out.
          await failAnalysisRun(db, run.id, 'INTERNAL_ERROR');
          return;
        }
        await architecture(run);
      } catch (error) {
        if (await failAnalysisRun(db, run.id, 'INTERNAL_ERROR').catch(() => false)) {
          logger.error({ err: error, runId }, 'analysis run failed');
        } else {
          // The repository was disconnected under it, or the run ended elsewhere.
          logger.info({ runId }, 'analysis run abandoned');
        }
      }
    },
  };
}
