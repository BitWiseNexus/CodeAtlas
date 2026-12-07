import {
  fileTreeQuerySchema,
  symbolSearchQuerySchema,
  type FileContentResponse,
  type FileDetailResponse,
  type FileTreeResponse,
  type SymbolDetailResponse,
  type SymbolSearchResponse,
} from '@codeatlas/shared';
import { Router } from 'express';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  loadedRepository,
  type RequireRepositoryAccess,
} from '../../middleware/repositoryAccess.js';
import { validate } from '../../middleware/validate.js';
import type { CodeService } from './service.js';

const fileParamsSchema = z.strictObject({ repositoryId: z.uuid(), fileId: z.uuid() });
const symbolParamsSchema = z.strictObject({ repositoryId: z.uuid(), symbolId: z.uuid() });

export interface CodeRouterDependencies {
  code: CodeService;
  requireRepositoryAccess: RequireRepositoryAccess;
}

/**
 * Routes under `/repositories/:repositoryId/files` and `/symbols`: what indexing found.
 * Files and symbols are always looked up through the repository the guard loaded, so an
 * ID from another repository does not exist here.
 */
export function createCodeRouter(deps: CodeRouterDependencies): Router {
  const { code, requireRepositoryAccess } = deps;
  const router = Router();

  router.use(requireAuth);

  router.get(
    '/:repositoryId/files',
    requireRepositoryAccess(),
    validate({ query: fileTreeQuerySchema }, async ({ query }, _req, res) => {
      const tree = await code.listDirectory(loadedRepository(res).id, query.path);
      if (tree === null) {
        throw notFound('Directory not found');
      }
      const body: FileTreeResponse = { data: tree };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/files/:fileId',
    requireRepositoryAccess(),
    validate({ params: fileParamsSchema }, async ({ params }, _req, res) => {
      const file = await code.getFile(loadedRepository(res).id, params.fileId);
      if (file === null) {
        throw notFound('File not found');
      }
      const body: FileDetailResponse = { data: file };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/files/:fileId/content',
    requireRepositoryAccess(),
    validate({ params: fileParamsSchema }, async ({ params }, _req, res) => {
      const content = await code.getFileContent(loadedRepository(res).id, params.fileId);
      if (content === null) {
        throw notFound('File not found');
      }
      const body: FileContentResponse = { data: content };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/symbols',
    requireRepositoryAccess(),
    validate({ query: symbolSearchQuerySchema }, async ({ query }, _req, res) => {
      const body: SymbolSearchResponse = {
        data: await code.searchSymbols(loadedRepository(res).id, query),
      };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/symbols/:symbolId',
    requireRepositoryAccess(),
    validate({ params: symbolParamsSchema }, async ({ params }, _req, res) => {
      const symbol = await code.getSymbol(loadedRepository(res).id, params.symbolId);
      if (symbol === null) {
        throw notFound('Symbol not found');
      }
      const body: SymbolDetailResponse = { data: symbol };
      res.json(body);
    }),
  );

  return router;
}
