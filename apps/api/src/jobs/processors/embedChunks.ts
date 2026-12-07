import {
  AiCallError,
  AiQuotaError,
  documentText,
  estimateTokens,
  type Ai,
} from '../../ai/index.js';
import { allowsAiProcessing } from '../../ai/consent.js';
import type { Db } from '../../lib/db.js';
import type { Logger } from '../../lib/logger.js';
import {
  copyByHash,
  countPending,
  markRejected,
  nextPending,
  saveVectors,
  type PendingChunk,
} from '../../modules/embeddings/store.js';
import { completeRun, failRun } from '../../modules/indexing/runs.js';
import type { IndexJob } from '../queues.js';

/**
 * Most texts sent in one request. Google documents no maximum; this is well below what
 * the API has been seen to accept.
 */
const MAX_BATCH_ITEMS = 32;
/** Most estimated tokens in one request, so a request never takes a whole minute's budget. */
const MAX_BATCH_TOKENS = 16_000;

/** What is stored for a chunk the AI service refuses however it is sent. */
const REJECTED = 'rejected';

/** Asks the queue to run the job again later; the run stays in the embedding stage. */
export class RetryableEmbeddingError extends Error {
  constructor() {
    super('The AI service could not be reached; the embedding job will be tried again');
    this.name = 'RetryableEmbeddingError';
  }
}

/** `waiting`: the quota is used up; run the job again at `until`. */
export type EmbedOutcome = { state: 'done' } | { state: 'waiting'; until: Date };

export interface EmbedChunksDependencies {
  db: Db;
  logger: Logger;
  /** `null` when this process has no AI key. */
  ai: Ai | null;
}

export interface EmbedChunksProcessor {
  /**
   * Embeds the chunks of a run's repository that have no vector yet, a batch at a time,
   * and ends the run when none are left. Safe to call again at any point: it works from
   * what the database says is missing, so nothing is embedded twice and nothing is lost
   * when it is interrupted.
   *
   * Throws `RetryableEmbeddingError` when the AI service is unreachable and more attempts
   * remain (`finalAttempt` false).
   */
  process(job: IndexJob, options: { finalAttempt: boolean }): Promise<EmbedOutcome>;
}

/** The text a chunk is embedded as: where it is from, its header, then the code. */
export function chunkEmbeddingText(chunk: PendingChunk): string {
  const trail =
    chunk.symbolName === null
      ? chunk.path
      : `${chunk.path} > ${chunk.symbolName.split('.').join(' > ')} (${(chunk.symbolKind ?? 'symbol').replace('_', ' ')})`;
  return documentText(trail, `\n${chunk.contextHeader}\n${chunk.content}`);
}

export function createEmbedChunksProcessor(deps: EmbedChunksDependencies): EmbedChunksProcessor {
  const { db, logger, ai } = deps;

  return {
    async process({ runId, repositoryId }, { finalAttempt }) {
      const log = logger.child({ runId, repositoryId });
      const run = await db.indexRun.findFirst({
        where: { id: runId, repositoryId, status: 'running', stage: 'embedding' },
        select: { chunksTotal: true, repository: true },
      });
      if (run === null) {
        log.info('run is not waiting to be embedded; nothing to do');
        return { state: 'done' };
      }
      const { repository } = run;

      /** Writes to the run only while it is still being embedded; `false` means stop. */
      const updateRun = async (data: { chunksEmbedded?: number; waitingUntil?: Date | null }) => {
        const result = await db.indexRun.updateMany({
          where: { id: runId, status: 'running', stage: 'embedding' },
          data,
        });
        return result.count > 0;
      };
      const fail = async (reason: string) => {
        await failRun(db, runId, 'AI_UNAVAILABLE');
        log.warn({ errorCode: 'AI_UNAVAILABLE', reason }, 'embedding failed');
        return { state: 'done' } as const;
      };

      if (ai === null) {
        return fail('not_configured');
      }
      /** Agreement was withdrawn. Nothing more is sent; the index itself is complete. */
      const endWithoutEmbedding = async () => {
        await db.$transaction((tx) => completeRun(tx, runId));
        log.info('AI processing is no longer agreed to; run ended without embedding');
        return { state: 'done' } as const;
      };
      /** Reads the agreement again. A repository that is gone is noticed by the next write. */
      const stillAgreed = async () => {
        const current = await db.repository.findUnique({
          where: { id: repositoryId },
          select: { isPrivate: true, aiProcessingAckAt: true },
        });
        return current === null || allowsAiProcessing(current);
      };
      if (!allowsAiProcessing(repository)) {
        return endWithoutEmbedding();
      }

      const context = { feature: 'embedding', priority: 'background', repositoryId } as const;
      const { model } = ai.embedding;
      const capacity = ai.embeddingCapacity('background');
      const maxItems = Math.max(1, Math.min(MAX_BATCH_ITEMS, capacity.requestsPerMinute));
      const maxTokens = Math.max(1, Math.min(MAX_BATCH_TOKENS, capacity.tokensPerMinute));

      await updateRun({ waitingUntil: null });
      await copyByHash(db, repositoryId, model);

      /** Whether the service has accepted anything in this job, i.e. key and model work. */
      let accepted = false;
      /** Set after a refusal for quota that left room for a smaller request. */
      let room: { requests: number; tokens: number } | null = null;
      /** Drops to one when requests with several texts are refused and single ones are not. */
      let batchLimit = maxItems;
      let firstBatch = true;

      for (;;) {
        // Agreement can be withdrawn while a run is being embedded: asked before each batch.
        if (!firstBatch && !(await stillAgreed())) {
          return endWithoutEmbedding();
        }
        firstBatch = false;

        const pending = await nextPending(db, repositoryId, maxItems);
        if (pending.length === 0) {
          break;
        }

        // One entry per distinct text, as many as fit the request and the room left.
        const batch: { chunk: PendingChunk; text: string }[] = [];
        const seen = new Set<string>();
        let tokens = 0;
        const itemLimit = Math.min(batchLimit, room?.requests ?? batchLimit);
        const tokenLimit = Math.min(maxTokens, room?.tokens ?? maxTokens);
        for (const chunk of pending) {
          if (seen.has(chunk.contentHash)) {
            continue;
          }
          const text = chunkEmbeddingText(chunk);
          const cost = estimateTokens(text);
          if (batch.length > 0 && (batch.length >= itemLimit || tokens + cost > tokenLimit)) {
            break;
          }
          seen.add(chunk.contentHash);
          batch.push({ chunk, text });
          tokens += cost;
        }

        const store = async (entries: typeof batch, vectors: readonly number[][]) => {
          await saveVectors(
            db,
            repositoryId,
            model,
            entries.map((entry, index) => ({
              contentHash: entry.chunk.contentHash,
              vector: vectors[index] ?? [],
            })),
          );
          accepted = true;
        };

        try {
          await store(
            batch,
            await ai.embed(
              batch.map((entry) => entry.text),
              context,
            ),
          );
          room = null;
        } catch (error) {
          if (error instanceof AiQuotaError) {
            const first = batch[0];
            const fits =
              room === null &&
              batch.length > 1 &&
              first !== undefined &&
              error.remaining.requests >= 1 &&
              error.remaining.tokens >= estimateTokens(first.text);
            if (fits) {
              // Less than a full batch is left of this minute or day: use it up.
              room = error.remaining;
              continue;
            }
            if (!(await updateRun({ waitingUntil: error.retryAt }))) {
              return { state: 'done' };
            }
            log.info(
              { scope: error.scope, until: error.retryAt.toISOString() },
              'embedding waits for the AI quota',
            );
            return { state: 'waiting', until: error.retryAt };
          }
          if (!(error instanceof AiCallError)) {
            throw error;
          }
          if (error.kind === 'unavailable') {
            if (!finalAttempt) {
              throw new RetryableEmbeddingError();
            }
            return fail(error.kind);
          }
          if (error.kind !== 'invalid_request') {
            // The key or the model was refused: nothing will work until that is fixed.
            return fail(error.kind);
          }

          // The service refused the request as it was. Find out which text it is about by
          // sending them one at a time; only a text refused alone is given up on.
          const refused: string[] = [];
          for (const entry of batch.length === 1 ? [] : batch) {
            try {
              await store([entry], await ai.embed([entry.text], context));
            } catch (single) {
              if (single instanceof AiCallError && single.kind === 'invalid_request') {
                refused.push(entry.chunk.id);
                continue;
              }
              if (single instanceof AiQuotaError) {
                if (!(await updateRun({ waitingUntil: single.retryAt }))) {
                  return { state: 'done' };
                }
                return { state: 'waiting', until: single.retryAt };
              }
              if (single instanceof AiCallError && single.kind === 'unavailable' && !finalAttempt) {
                throw new RetryableEmbeddingError();
              }
              return fail(single instanceof AiCallError ? single.kind : 'unknown');
            }
          }
          if (batch.length === 1 && batch[0] !== undefined) {
            refused.push(batch[0].chunk.id);
          }
          if (!accepted) {
            // Nothing has ever been accepted, so the fault is more likely in how CodeAtlas
            // asks than in these texts. Giving up on the chunks would hide that.
            return fail('invalid_request');
          }
          if (refused.length === 0) {
            // Every text was accepted alone: it is the batch the service does not take.
            batchLimit = 1;
            log.warn('the AI service refused a batch but took its texts singly; sending singly');
          } else {
            await markRejected(db, repositoryId, refused, REJECTED);
            log.warn({ chunks: refused.length }, 'the AI service refused to embed some chunks');
          }
          room = null;
        }

        const left = await countPending(db, repositoryId);
        if (!(await updateRun({ chunksEmbedded: Math.max(0, run.chunksTotal - left) }))) {
          log.info('run was ended or its repository disconnected; embedding abandoned');
          return { state: 'done' };
        }
      }

      await updateRun({ chunksEmbedded: run.chunksTotal });
      if (await db.$transaction((tx) => completeRun(tx, runId))) {
        log.info({ chunks: run.chunksTotal }, 'index run completed');
      }
      return { state: 'done' };
    },
  };
}
