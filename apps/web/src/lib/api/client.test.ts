import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { describe, expect, it } from 'vitest';
import { ApiClientError, apiClient, toApiClientError } from './client';
import { fetchHealth } from './health';

/** Builds an Axios adapter that answers every request with the given status and body. */
function respondWith(
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
): AxiosAdapter {
  return (config) => {
    const response: AxiosResponse = {
      status,
      statusText: '',
      data,
      headers: new AxiosHeaders(headers),
      config,
    };
    if (status >= 200 && status < 300) {
      return Promise.resolve(response);
    }
    return Promise.reject(
      new AxiosError(
        `Request failed with status code ${String(status)}`,
        'ERR_BAD_RESPONSE',
        config,
        null,
        response,
      ),
    );
  };
}

/** Builds an Axios adapter that fails without any response, as a dead server would. */
function failWith(code: string): AxiosAdapter {
  return (config) => Promise.reject(new AxiosError('failed', code, config, null));
}

async function rejection(promise: Promise<unknown>): Promise<ApiClientError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiClientError);
    return error as ApiClientError;
  }
  throw new Error('Expected the request to fail');
}

describe('apiClient', () => {
  it('sends requests to /api/v1 with the headers the API expects', async () => {
    let captured: { url: string | undefined; baseURL: string | undefined; header: unknown } | null =
      null;

    await apiClient.get('/health', {
      adapter: (config) => {
        captured = {
          url: config.url,
          baseURL: config.baseURL,
          header: config.headers.get('X-Requested-With'),
        };
        return respondWith(200, { data: {} })(config);
      },
    });

    expect(captured).toEqual({ url: '/health', baseURL: '/api/v1', header: 'codeatlas' });
    expect(apiClient.defaults.withCredentials).toBe(true);
  });

  it('turns an API error envelope into an ApiClientError with code, status and request ID', async () => {
    const adapter = respondWith(429, {
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests. Try again shortly.',
        details: { retryAfterSeconds: 12 },
        requestId: 'req-123',
      },
    });

    const error = await rejection(apiClient.get('/anything', { adapter }));

    expect(error).toMatchObject({
      code: 'RATE_LIMITED',
      message: 'Too many requests. Try again shortly.',
      status: 429,
      requestId: 'req-123',
      details: { retryAfterSeconds: 12 },
    });
  });

  it('reports a readable message when the API cannot be reached at all', async () => {
    const error = await rejection(apiClient.get('/health', { adapter: failWith('ERR_NETWORK') }));

    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.status).toBeNull();
    expect(error.message).toBe(
      'Cannot reach the CodeAtlas API. Check that it is running, then try again.',
    );
  });

  it.each([502, 503, 504])(
    'treats a bare %i from the dev proxy as the API being unreachable',
    async (status) => {
      const adapter = respondWith(status, '');

      const error = await rejection(apiClient.get('/health', { adapter }));

      expect(error.code).toBe('NETWORK_ERROR');
      expect(error.status).toBe(status);
      expect(error.message).toMatch(/Cannot reach the CodeAtlas API/);
    },
  );

  it('keeps the server message when a 503 does carry an error envelope', async () => {
    const adapter = respondWith(503, {
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'A required service is unavailable',
        requestId: 'req-9',
      },
    });

    const error = await rejection(apiClient.get('/health/ready', { adapter }));

    expect(error.code).toBe('SERVICE_UNAVAILABLE');
    expect(error.message).toBe('A required service is unavailable');
  });

  it('reports a timeout distinctly', async () => {
    const error = await rejection(apiClient.get('/health', { adapter: failWith('ECONNABORTED') }));

    expect(error.code).toBe('TIMEOUT');
    expect(error.message).toMatch(/took too long/);
  });

  it('does not show a non-envelope error body to the user', async () => {
    const adapter = respondWith(500, '<html><body>Stack trace: at secret.ts:42</body></html>', {
      'x-request-id': 'req-500',
    });

    const error = await rejection(apiClient.get('/anything', { adapter }));

    expect(error.code).toBe('UNEXPECTED_RESPONSE');
    expect(error.message).toBe('The API returned an unexpected response (HTTP 500).');
    expect(error.message).not.toMatch(/secret/);
    expect(error.requestId).toBe('req-500');
  });
});

describe('toApiClientError', () => {
  it('returns an existing ApiClientError unchanged', () => {
    const original = new ApiClientError('NOT_FOUND', 'Missing', { status: 404 });

    expect(toApiClientError(original)).toBe(original);
  });

  it('hides the text of an unknown thrown value', () => {
    const error = toApiClientError(new TypeError('internal detail'));

    expect(error.code).toBe('UNEXPECTED_RESPONSE');
    expect(error.message).not.toMatch(/internal detail/);
  });
});

describe('fetchHealth', () => {
  it('returns the health payload from a valid response', async () => {
    const original = apiClient.defaults.adapter;
    apiClient.defaults.adapter = respondWith(200, { data: { status: 'ok', version: '0.1.0' } });
    try {
      await expect(fetchHealth()).resolves.toEqual({ status: 'ok', version: '0.1.0' });
    } finally {
      apiClient.defaults.adapter = original;
    }
  });

  it('rejects a 200 response whose body does not match the contract', async () => {
    const original = apiClient.defaults.adapter;
    apiClient.defaults.adapter = respondWith(200, { unexpected: true });
    try {
      const error = await rejection(fetchHealth());
      expect(error.code).toBe('UNEXPECTED_RESPONSE');
    } finally {
      apiClient.defaults.adapter = original;
    }
  });
});
