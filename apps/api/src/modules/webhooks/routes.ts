import express, { Router } from 'express';
import { z } from 'zod';
import { AppError, serviceUnavailable, validationError } from '../../lib/errors.js';
import { hasSignatureShape, isValidSignature } from './signature.js';
import { WebhookPayloadError, type WebhookService } from './service.js';

/** GitHub's largest payload; anything larger is never sent. */
const WEBHOOK_BODY_LIMIT = '25mb';

const deliveryHeadersSchema = z.object({
  event: z.string().regex(/^[a-z_]{1,64}$/),
  deliveryId: z.string().regex(/^[A-Za-z0-9-]{1,100}$/),
});

function invalidSignature(): AppError {
  return new AppError('UNAUTHENTICATED', 401, 'The webhook signature is missing or does not match');
}

export interface WebhookRouterDependencies {
  /** Without a secret no delivery can be authenticated, so every one is refused. */
  secret: string | undefined;
  webhooks: WebhookService;
}

/**
 * `POST /webhooks/github`: GitHub App events. Mounted before the JSON parser, the CSRF
 * check and the rate limiter: the signature over the raw bytes is what authenticates it,
 * and nothing is parsed before the signature has been checked.
 */
export function createWebhookRouter(deps: WebhookRouterDependencies): Router {
  const router = Router();

  router.post(
    '/github',
    // Refused before the body is read: without a secret, or without a signature of the
    // right shape, there is nothing a body could change.
    (req, _res, next) => {
      if (deps.secret === undefined) {
        throw serviceUnavailable('Webhooks are not configured on this server');
      }
      if (!hasSignatureShape(req.get('x-hub-signature-256'))) {
        throw invalidSignature();
      }
      next();
    },
    express.raw({ type: () => true, limit: WEBHOOK_BODY_LIMIT }),
    async (req, res) => {
      const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (
        deps.secret === undefined ||
        !isValidSignature(deps.secret, body, req.get('x-hub-signature-256'))
      ) {
        throw invalidSignature();
      }

      const headers = deliveryHeadersSchema.safeParse({
        event: req.get('x-github-event'),
        deliveryId: req.get('x-github-delivery'),
      });
      if (!headers.success) {
        throw validationError([
          { path: 'headers', message: 'X-GitHub-Event and X-GitHub-Delivery are required' },
        ]);
      }
      if (!req.is('application/json')) {
        throw validationError([
          { path: 'headers.content-type', message: 'The webhook must send application/json' },
        ]);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        throw validationError([{ path: 'body', message: 'The body is not JSON' }]);
      }

      try {
        const outcome = await deps.webhooks.receive({ ...headers.data, payload });
        res.status(outcome === 'processed' ? 202 : 200).json({ data: { outcome } });
      } catch (error) {
        if (error instanceof WebhookPayloadError) {
          throw validationError([{ path: 'body', message: error.message }]);
        }
        throw error;
      }
    },
  );

  return router;
}
