import { ApiClientError } from '../lib/api/client';

interface ErrorMessageProps {
  /** Whatever a query or mutation failed with. */
  error: unknown;
  /** Short heading describing what failed, e.g. "Could not load repositories". */
  title?: string;
  /** When provided, a "Try again" button calls it. */
  onRetry?: () => void;
}

const FALLBACK_MESSAGE = 'Something went wrong. Please try again.';

/**
 * Shared display for failed API calls. Shows the readable message from the API client and,
 * when the server supplied one, the request ID to quote when reporting the problem.
 */
export function ErrorMessage({ error, title, onRetry }: ErrorMessageProps) {
  const message = error instanceof ApiClientError ? error.message : FALLBACK_MESSAGE;
  const requestId = error instanceof ApiClientError ? error.requestId : null;

  return (
    <div
      role="alert"
      className="max-w-md rounded-lg border border-red-800 bg-red-950 px-4 py-3 text-sm text-red-200"
    >
      {title ? <p className="font-medium text-red-100">{title}</p> : null}
      <p>{message}</p>
      {requestId ? (
        <p className="mt-2 text-xs text-red-300/80">
          Reference: <code className="font-mono">{requestId}</code>
        </p>
      ) : null}
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded-md border border-red-700 px-3 py-1 text-red-100 hover:bg-red-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-400"
        >
          Try again
        </button>
      ) : null}
    </div>
  );
}
