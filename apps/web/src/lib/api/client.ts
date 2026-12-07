import { apiErrorSchema } from '@codeatlas/shared';
import axios, { isAxiosError, isCancel } from 'axios';

/**
 * Codes for failures that happen before a valid API error envelope is received.
 * Server-defined codes (`NOT_FOUND`, `RATE_LIMITED`, ...) are passed through unchanged.
 */
export type ClientErrorCode = 'NETWORK_ERROR' | 'TIMEOUT' | 'UNEXPECTED_RESPONSE';

/** The single error type every API call rejects with. */
export class ApiClientError extends Error {
  /** Server error code, or a `ClientErrorCode` when the API could not answer properly. */
  readonly code: string;
  /** HTTP status, or `null` when no response was received. */
  readonly status: number | null;
  /** Server-side request ID to quote when reporting a problem, if the API provided one. */
  readonly requestId: string | null;
  readonly details: unknown;

  constructor(
    code: string,
    message: string,
    options: { status?: number | null; requestId?: string | null; details?: unknown } = {},
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.status = options.status ?? null;
    this.requestId = options.requestId ?? null;
    this.details = options.details;
  }
}

const UNREACHABLE_MESSAGE =
  'Cannot reach the CodeAtlas API. Check that it is running, then try again.';

/** Statuses a proxy or gateway returns when the API behind it is not answering. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** Converts anything an Axios call can reject with into an `ApiClientError`. */
export function toApiClientError(error: unknown): ApiClientError {
  if (error instanceof ApiClientError) {
    return error;
  }

  if (!isAxiosError(error)) {
    return new ApiClientError('UNEXPECTED_RESPONSE', 'Something went wrong. Please try again.');
  }

  const { response } = error;

  if (!response) {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return new ApiClientError('TIMEOUT', 'The CodeAtlas API took too long to respond.');
    }
    return unreachableError();
  }

  const headerValue: unknown = response.headers['x-request-id'];
  return errorFromResponse(
    response.status,
    response.data,
    typeof headerValue === 'string' ? headerValue : null,
  );
}

/** The error for a request that got no answer at all. */
export function unreachableError(): ApiClientError {
  return new ApiClientError('NETWORK_ERROR', UNREACHABLE_MESSAGE);
}

/**
 * The error for an answer with an error status: the API's own error when the body is its
 * error envelope, otherwise a description of what came back instead.
 */
export function errorFromResponse(
  status: number,
  body: unknown,
  headerRequestId: string | null,
): ApiClientError {
  const envelope = apiErrorSchema.safeParse(body);
  if (envelope.success) {
    const { code, message, details, requestId } = envelope.data.error;
    return new ApiClientError(code, message, { status, requestId, details });
  }

  if (GATEWAY_STATUSES.has(status)) {
    return new ApiClientError('NETWORK_ERROR', UNREACHABLE_MESSAGE, {
      status,
      requestId: headerRequestId,
    });
  }

  return new ApiClientError(
    'UNEXPECTED_RESPONSE',
    `The API returned an unexpected response (HTTP ${String(status)}).`,
    { status, requestId: headerRequestId },
  );
}

/** Anything with Zod's `safeParse`; typed structurally so this file needs no schema library. */
interface ResponseSchema<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

/**
 * Checks a successful response against the schema both apps share and returns the typed
 * body. A mismatch means the web app and the API are out of step.
 */
export function parseResponse<T>(
  schema: ResponseSchema<T>,
  response: { data: unknown; status: number },
): T {
  const parsed = schema.safeParse(response.data);
  if (!parsed.success) {
    throw new ApiClientError(
      'UNEXPECTED_RESPONSE',
      'The API returned an unexpected response. The web app and API may be out of sync.',
      { status: response.status },
    );
  }
  return parsed.data;
}

/** Where the API is: the same origin, proxied to the API in development. */
export const API_BASE_URL = '/api/v1';

/** The header the API requires on every state-changing request (CSRF defence). */
export const CSRF_HEADER = { 'X-Requested-With': 'codeatlas' } as const;

/**
 * Axios instance for every call to the CodeAtlas API, except an answer streamed by chat,
 * which needs `fetch` (`lib/api/chat.ts`).
 *
 * Requests go to the same origin (`/api/v1`, proxied to the API in development), carry the
 * session cookie, and send the custom header the API requires on state-changing requests.
 * Every failure is rejected as an `ApiClientError`.
 */
export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15_000,
  withCredentials: true,
  headers: {
    Accept: 'application/json',
    ...CSRF_HEADER,
  },
});

apiClient.interceptors.response.use(
  (response) => response,
  (error: unknown) => {
    // A cancelled request is not a failure; let the caller (TanStack Query) see it as-is.
    if (isCancel(error)) {
      return Promise.reject(error);
    }
    return Promise.reject(toApiClientError(error));
  },
);
