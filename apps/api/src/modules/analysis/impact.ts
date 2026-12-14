import {
  IMPACT_FILE_LIMIT,
  IMPACT_MODULE_LIMIT,
  IMPACT_USES_LIMIT,
  impactModuleOf,
  type AffectedFile,
  type FileRef,
  type Impact,
  type ImpactBody,
  type ImpactExplanation,
  type ImpactExplanationStatus,
  type ImpactModule,
  type ImpactUse,
} from '@codeatlas/shared';
import { allowsAiProcessing } from '../../ai/consent.js';
import { AiCallError, AiQuotaError, type Ai } from '../../ai/index.js';
import type { Repository as RepositoryRecord } from '../../generated/prisma/client.js';
import type { Db } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { GraphService, ImportBetween } from '../graph/service.js';
import {
  EXPLANATION_SETTINGS,
  EXPLANATION_SYSTEM_INSTRUCTION,
  buildExplanationPrompt,
  explainedFiles,
  explanationResponseSchema,
  parseExplanation,
} from './impactPrompt.js';
import { repairNote } from './prompts.js';

/** Calls an explanation may need: one, and one more if its answer cannot be used. */
const EXPLANATION_ATTEMPTS = 2;

export interface ImpactServiceDependencies {
  db: Db;
  logger: Logger;
  /** `null` when this server has no AI key: results then come without an explanation. */
  ai: Ai | null;
  graph: Pick<GraphService, 'getReach' | 'getNearerImports' | 'getSymbolUses'>;
  /** Most affected files listed; `IMPACT_FILE_LIMIT` unless a test wants to reach it. */
  fileLimit?: number;
}

export interface ImpactService {
  /**
   * The files that may be affected when the given files change, each with the import
   * that brings it in, worked out from the stored graph. With `explain`, a model is asked
   * for an account of the result; if that cannot be had, the result says why and is
   * otherwise the same.
   */
  analyse(repository: RepositoryRecord, userId: string, body: ImpactBody): Promise<Impact>;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function withoutExplanation(status: ImpactExplanationStatus): ImpactExplanation {
  return { status, summary: null, notes: [], model: null };
}

/** Affected files counted by distance and by directory. */
function totals(reach: readonly { file: FileRef; distance: number }[]) {
  const byDistance = new Map<number, number>();
  const byModule = new Map<string, ImpactModule>();
  for (const { file, distance } of reach) {
    byDistance.set(distance, (byDistance.get(distance) ?? 0) + 1);
    const path = impactModuleOf(file.path);
    const entry = byModule.get(path);
    if (entry === undefined) {
      byModule.set(path, { path, files: 1, nearest: distance });
    } else {
      entry.files += 1;
      entry.nearest = Math.min(entry.nearest, distance);
    }
  }
  return {
    distances: [...byDistance]
      .map(([distance, files]) => ({ distance, files }))
      .sort((a, b) => a.distance - b.distance),
    modules: [...byModule.values()]
      .sort((a, b) => b.files - a.files || a.nearest - b.nearest || compare(a.path, b.path))
      .slice(0, IMPACT_MODULE_LIMIT),
  };
}

export function createImpactService(deps: ImpactServiceDependencies): ImpactService {
  const { db, logger, ai, graph } = deps;
  const fileLimit = deps.fileLimit ?? IMPACT_FILE_LIMIT;

  /**
   * Asks the model for an account of the result. Never fails the request: whatever goes
   * wrong, the result stands as computed and says why it has no account (ADR-012).
   */
  async function explain(
    repository: RepositoryRecord,
    userId: string,
    result: Omit<Impact, 'explanation'>,
  ): Promise<ImpactExplanation> {
    if (result.affected.length === 0) {
      return withoutExplanation('not_needed');
    }
    if (ai === null) {
      return withoutExplanation('no_ai');
    }
    if (!allowsAiProcessing(repository)) {
      return withoutExplanation('no_consent');
    }

    const context = {
      feature: 'impact' as const,
      priority: 'interactive' as const,
      userId,
      repositoryId: repository.id,
    };
    const told = explainedFiles(result);
    try {
      if (!(await ai.canAfford('fast', 1, 'interactive'))) {
        return withoutExplanation('quota_exhausted');
      }
      const prompt = buildExplanationPrompt(result, `${repository.owner}/${repository.name}`);
      let note = '';
      for (let attempt = 1; attempt <= EXPLANATION_ATTEMPTS; attempt += 1) {
        const answer = await ai.generate(
          {
            role: 'fast',
            system: EXPLANATION_SYSTEM_INSTRUCTION,
            prompt: `${prompt}${note}`,
            ...EXPLANATION_SETTINGS,
            responseJsonSchema: explanationResponseSchema(
              told.changed.length,
              told.affected.length,
            ),
          },
          context,
        );
        const check = parseExplanation(answer.text, told.changed.length, told.affected.length);
        if (check.ok) {
          return {
            status: 'generated',
            summary: check.explanation.summary,
            // Positions become the files' IDs here, so a note can only be about a real file.
            notes: check.explanation.notes.flatMap(({ list, index, note: text }) => {
              const fileId =
                list === 'changed' ? told.changed[index]?.id : told.affected[index]?.file.id;
              return fileId === undefined ? [] : [{ fileId, note: text }];
            }),
            model: answer.model,
          };
        }
        // The reason is CodeAtlas's own wording; the answer itself is never logged.
        logger.warn(
          { repositoryId: repository.id, attempt, reason: check.reason },
          'impact explanation rejected',
        );
        note = repairNote(check.reason);
      }
      return withoutExplanation('invalid_output');
    } catch (error) {
      if (error instanceof AiQuotaError) {
        return withoutExplanation('quota_exhausted');
      }
      if (!(error instanceof AiCallError)) {
        // Redis unreachable for the budget, say: still not a reason to answer nothing.
        logger.warn(
          { repositoryId: repository.id, reason: error instanceof Error ? error.name : 'unknown' },
          'impact explanation failed unexpectedly',
        );
      }
      return withoutExplanation('unavailable');
    }
  }

  return {
    async analyse(repository, userId, body) {
      const commitSha = repository.indexedCommitSha;
      if (commitSha === null) {
        throw new AppError(
          'REPOSITORY_NOT_READY',
          409,
          'This repository has not been indexed yet.',
        );
      }

      const paths = [...new Set(body.paths)];
      const changed: FileRef[] = (
        await db.file.findMany({
          where: { repositoryId: repository.id, path: { in: paths } },
          select: { id: true, path: true, language: true },
        })
      ).sort((a, b) => compare(a.path, b.path));
      const known = new Set(changed.map((file) => file.path));

      const reach = await graph.getReach(
        repository.id,
        changed.map((file) => file.id),
        body.maxDepth,
      );
      // Nearest first: when a file is kept, so is every file nearer than it, and with them
      // the whole way from it to a changed file.
      const kept = reach.slice(0, fileLimit);

      const fileOf = new Map<string, FileRef>();
      for (const file of changed) {
        fileOf.set(file.id, file);
      }
      for (const { file } of kept) {
        fileOf.set(file.id, file);
      }

      const imports = await graph.getNearerImports(repository.id, [
        ...changed.map((file) => ({ id: file.id, distance: 0 })),
        ...kept.map(({ file, distance }) => ({ id: file.id, distance })),
      ]);
      const routes = new Map<string, { target: FileRef; via: ImportBetween }[]>();
      for (const via of imports) {
        const target = fileOf.get(via.targetId);
        if (target === undefined) {
          continue;
        }
        const list = routes.get(via.sourceId);
        if (list === undefined) {
          routes.set(via.sourceId, [{ target, via }]);
        } else {
          list.push({ target, via });
        }
      }

      // The route shown is the one to the file whose path sorts first, so the same
      // question always gets the same answer.
      const chosen = kept.flatMap(({ file, distance }) => {
        const list = (routes.get(file.id) ?? []).sort((a, b) =>
          compare(a.target.path, b.target.path),
        );
        const first = list[0];
        // Without one the index changed between the two readings; the file is left out.
        return first === undefined ? [] : [{ file, distance, first, others: list.length - 1 }];
      });

      const uses = new Map<string, ImpactUse[]>();
      for (const row of await graph.getSymbolUses(
        repository.id,
        chosen.map(({ file, first }) => ({ sourceFileId: file.id, targetFileId: first.target.id })),
      )) {
        const list = uses.get(row.sourceFileId);
        if (list === undefined) {
          uses.set(row.sourceFileId, [{ name: row.name, kind: row.kind }]);
        } else {
          list.push({ name: row.name, kind: row.kind });
        }
      }

      const affected: AffectedFile[] = chosen.map(({ file, distance, first, others }) => {
        const used = uses.get(file.id) ?? [];
        return {
          file,
          distance,
          module: impactModuleOf(file.path),
          via: {
            file: first.target,
            specifiers: first.via.specifiers,
            kinds: first.via.kinds,
            importedNames: first.via.importedNames,
            line: first.via.line,
          },
          otherRoutes: others,
          uses: used.slice(0, IMPACT_USES_LIMIT),
          useCount: used.length,
        };
      });

      const result: Omit<Impact, 'explanation'> = {
        commitSha,
        maxDepth: body.maxDepth,
        changed,
        unknownPaths: paths.filter((path) => !known.has(path)),
        affected,
        affectedCount: reach.length,
        ...totals(reach),
        truncated: reach.length > fileLimit,
      };
      return {
        ...result,
        explanation: body.explain
          ? await explain(repository, userId, result)
          : withoutExplanation('not_requested'),
      };
    },
  };
}
