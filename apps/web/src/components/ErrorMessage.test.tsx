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
});
