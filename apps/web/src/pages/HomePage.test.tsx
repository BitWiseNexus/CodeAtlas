import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomePage } from './HomePage';

function stubFetch(implementation: () => Promise<Response>) {
  const fetchMock = vi.fn(implementation);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HomePage', () => {
  it('shows the API version when the health check succeeds', async () => {
    const fetchMock = stubFetch(() =>
      Promise.resolve(Response.json({ data: { status: 'ok', version: '1.2.3' } })),
    );

    render(<HomePage />);

    expect(screen.getByRole('heading', { name: 'CodeAtlas' })).toBeInTheDocument();
    expect(await screen.findByText('API online · v1.2.3')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/health', expect.anything());
  });

  it('shows an alert when the API cannot be reached', async () => {
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));

    render(<HomePage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('API unreachable');
  });

  it('shows an alert when the API returns an unexpected body', async () => {
    stubFetch(() => Promise.resolve(Response.json({ unexpected: true })));

    render(<HomePage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('API unreachable');
  });

  it('shows an alert when the API responds with an error status', async () => {
    stubFetch(() => Promise.resolve(new Response('Bad Gateway', { status: 502 })));

    render(<HomePage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('API unreachable');
  });
});
