import type { ValidationIssue } from '@codeatlas/shared';
import type { Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';
import { validationError } from '../lib/errors.js';

/** Zod schemas for the parts of a request a route accepts. Omitted parts are not read. */
export interface RequestSchemas {
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
}

/** The parsed, typed values for exactly the parts that have a schema. */
export type ValidatedInput<S extends RequestSchemas> = {
  [K in keyof S & keyof RequestSchemas]: S[K] extends z.ZodType ? z.infer<S[K]> : never;
};

const PARTS = ['params', 'query', 'body'] as const;

/**
 * Wraps a route handler so it only runs with validated input.
 *
 * Every problem across params, query and body is collected and returned together as one
 * `VALIDATION_ERROR`. The handler receives the parsed values (with defaults and coercions
 * applied) instead of reading `req` directly.
 *
 * Object schemas should be `z.strictObject(...)` so unknown keys are rejected.
 *
 * @example
 * router.post('/', validate({ body: createSchema }, async ({ body }, _req, res) => {
 *   res.status(201).json({ data: await create(body) });
 * }));
 */
export function validate<S extends RequestSchemas>(
  schemas: S,
  handler: (input: ValidatedInput<S>, req: Request, res: Response) => unknown,
): RequestHandler {
  return async (req, res) => {
    const input: Record<string, unknown> = {};
    const issues: ValidationIssue[] = [];

    for (const part of PARTS) {
      const schema = schemas[part];
      if (!schema) {
        continue;
      }

      const result = schema.safeParse(req[part]);
      if (result.success) {
        input[part] = result.data;
        continue;
      }

      for (const issue of result.error.issues) {
        issues.push({ path: [part, ...issue.path].join('.'), message: issue.message });
      }
    }

    if (issues.length > 0) {
      throw validationError(issues);
    }

    // Safe: `input` has a parsed value for every key of `schemas`, built in the loop above.
    await handler(input as ValidatedInput<S>, req, res);
  };
}
