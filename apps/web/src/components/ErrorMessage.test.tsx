import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../lib/api/client';
import { ErrorMessage } from './ErrorMessage';

describe('ErrorMessage', () => {
  it('shows the message and request ID from an API error', () => {
    const error = new ApiClientError('RATE_LIMITED', 'Too many requests. Try again shortly.', {
      status: 429,
      requestId: '0193a5c2-7b1e-7c3a-9f00-3f2b8d1e4a55',
    });

    render(<ErrorMessage title="Could not load repositories" error={error} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Could not load repositories');
    expect(alert).toHaveTextContent('Too many requests. Try again shortly.');
    expect(alert).toHaveTextContent('Reference: 0193a5c2-7b1e-7c3a-9f00-3f2b8d1e4a55');
  });

  it('omits the reference line when there is no request ID', () => {
    render(<ErrorMessage error={new ApiClientError('NETWORK_ERROR', 'Cannot reach the API.')} />);

    expect(screen.getByRole('alert')).toHaveTextContent('Cannot reach the API.');
    expect(screen.queryByText(/Reference:/)).not.toBeInTheDocument();
  });

  it('shows a generic message instead of the raw text of an unknown error', () => {
    render(
      <ErrorMessage error={new TypeError("Cannot read properties of undefined (reading 'x')")} />,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Something went wrong. Please try again.');
    expect(alert).not.toHaveTextContent('Cannot read properties');
  });

  it('renders a retry button only when a retry handler is given', () => {
    const onRetry = vi.fn();
    const error = new ApiClientError('NETWORK_ERROR', 'Cannot reach the API.');

    const { rerender } = render(<ErrorMessage error={error} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    rerender(<ErrorMessage error={error} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('shows what was wrong with a rejected request instead of the general message', () => {
    const error = new ApiClientError('VALIDATION_ERROR', 'Request validation failed', {
      status: 400,
      details: [
        { path: 'body.trackedBranch', message: 'No such branch in this repository' },
        { path: 'body.url', message: 'This repository is private.' },
      ],
    });

    render(<ErrorMessage error={error} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('No such branch in this repository');
    expect(alert).toHaveTextContent('This repository is private.');
    expect(alert).not.toHaveTextContent('Request validation failed');
  });

  it('falls back to the general message when a rejected request carries no usable details', () => {
    const error = new ApiClientError('VALIDATION_ERROR', 'Request body could not be parsed', {
      status: 400,
      details: { unexpected: 'shape' },
    });

    render(<ErrorMessage error={error} />);

    expect(screen.getByRole('alert')).toHaveTextContent('Request body could not be parsed');
  });

  it('offers to sign in again, returning to the current page, when GitHub access has lapsed', () => {
    window.history.replaceState(null, '', '/repos?tab=all');
    const error = new ApiClientError(
      'GITHUB_REAUTH_REQUIRED',
      'Your GitHub authorization has expired. Sign in again to continue.',
      { status: 401 },
    );

    render(<ErrorMessage error={error} onRetry={vi.fn()} />);

    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute(
      'href',
      '/api/v1/auth/github/login?returnTo=%2Frepos%3Ftab%3Dall',
    );
    // Retrying cannot help until the user has signed in again.
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    window.history.replaceState(null, '', '/');
  });
});
