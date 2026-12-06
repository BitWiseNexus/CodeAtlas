import { validationIssueSchema } from '@codeatlas/shared';
import { loginUrl } from '../lib/api/auth';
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
 * What to tell the user. A rejected request carries one message per problem, which says
 * more than the general "Request validation failed", so those are shown instead.
 */
function messagesOf(error: unknown): string[] {
  if (!(error instanceof ApiClientError)) {
    return [FALLBACK_MESSAGE];
  }
  if (error.code === 'VALIDATION_ERROR') {
    const issues = validationIssueSchema.array().safeParse(error.details);
    if (issues.success && issues.data.length > 0) {
      return issues.data.map((issue) => issue.message);
    }
  }
  return [error.message];
}

/**
 * Shared display for failed API calls. Shows the readable message from the API client and,
 * when the server supplied one, the request ID to quote when reporting the problem. When
 * GitHub access has lapsed it offers the way out: signing in again.
 */
export function ErrorMessage({ error, title, onRetry }: ErrorMessageProps) {
  const requestId = error instanceof ApiClientError ? error.requestId : null;
  const needsSignIn = error instanceof ApiClientError && error.code === 'GITHUB_REAUTH_REQUIRED';

  return (
    <div
      role="alert"
      className="max-w-md rounded-lg border border-red-800 bg-red-950 px-4 py-3 text-sm text-red-200"
    >
      {title ? <p className="font-medium text-red-100">{title}</p> : null}
      {messagesOf(error).map((message) => (
        <p key={message}>{message}</p>
      ))}
      {requestId ? (
        <p className="mt-2 text-xs text-red-300/80">
          Reference: <code className="font-mono">{requestId}</code>
        </p>
      ) : null}
      {needsSignIn ? (
        <a
          href={loginUrl(`${window.location.pathname}${window.location.search}`)}
          className="mt-3 inline-block rounded-md border border-red-700 px-3 py-1 text-red-100 hover:bg-red-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-400"
        >
          Sign in again
        </a>
      ) : null}
      {onRetry && !needsSignIn ? (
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
