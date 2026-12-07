import {
  chatScopeSchema,
  type AiUsage,
  type ChatCitation,
  type ChatMessage,
  type ChatScope,
} from '@codeatlas/shared';
import { ApiClientError } from '../../lib/api/client';
import { formatDateTime } from '../indexing/labels';

type Location = Pick<ChatCitation, 'path' | 'startLine' | 'endLine'>;

/** `src/auth.ts:12–30`, or `src/auth.ts:12` for one line. */
export function locationText({ path, startLine, endLine }: Location): string {
  return startLine === endLine
    ? `${path}:${String(startLine)}`
    : `${path}:${String(startLine)}–${String(endLine)}`;
}

/** The directory a file is in; the empty string for the root. */
export function parentDirectory(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/** The cited lines in the file explorer. */
export function explorerLink(repositoryId: string, fileId: string, location: Location): string {
  const params = new URLSearchParams({
    file: fileId,
    lines: `${String(location.startLine)}-${String(location.endLine)}`,
  });
  return `/repos/${repositoryId}/files?${params.toString()}`;
}

/**
 * The cited lines on GitHub, at the commit the answer was read from, so the link shows
 * exactly what the answer saw even after the branch moves on. `null` without either.
 */
export function githubPermalink(
  htmlUrl: string | null,
  commitSha: string | null,
  location: Location,
): string | null {
  if (htmlUrl === null || commitSha === null || !/^[0-9a-f]{7,64}$/i.test(commitSha)) {
    return null;
  }
  const path = location.path.split('/').map(encodeURIComponent).join('/');
  const lines =
    location.startLine === location.endLine
      ? `L${String(location.startLine)}`
      : `L${String(location.startLine)}-L${String(location.endLine)}`;
  return `${htmlUrl.replace(/\/+$/, '')}/blob/${commitSha}/${path}#${lines}`;
}

/**
 * The scope typed into the scope field: `null` for the whole repository, `undefined` when
 * it is not a path inside the repository.
 */
export function scopeFromInput(text: string): ChatScope | null | undefined {
  const parsed = chatScopeSchema.safeParse({ pathPrefix: text.trim() });
  if (!parsed.success) {
    return undefined;
  }
  return parsed.data.pathPrefix === '' ? null : parsed.data;
}

function resetsAt(details: unknown): string | null {
  if (typeof details !== 'object' || details === null || !('resetsAt' in details)) {
    return null;
  }
  const value = details.resetsAt;
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}

/**
 * What to say when a question was refused before its answer started, for the refusals
 * that have something better to say than the API's message. `null` for any other error.
 */
export function questionErrorText(error: unknown): string | null {
  if (!(error instanceof ApiClientError)) {
    return null;
  }
  switch (error.code) {
    case 'AI_QUOTA_EXHAUSTED': {
      const until = resetsAt(error.details);
      return until === null
        ? 'The AI quota for chat is used up for now. Try again later.'
        : `The AI quota for chat is used up until ${formatDateTime(until)}.`;
    }
    case 'AI_ACK_REQUIRED':
      return 'This repository is private, and you have not agreed to send its code to Gemini. Questions can be asked once you agree.';
    case 'REPOSITORY_NOT_READY':
      return 'This repository has not been indexed yet. Questions can be asked once its first index is done.';
    case 'RATE_LIMITED':
      return 'That is a lot of questions in a short time. Wait a minute, then ask again.';
    case 'AI_UNAVAILABLE':
      return error.status === 503
        ? 'AI features are off on this server: no AI key is configured.'
        : `${error.message} Try again in a moment.`;
    default:
      return null;
  }
}

/**
 * The stored messages to show while a question of this session is being answered. The page
 * shows that question and its answer itself; if the stored session was read after the
 * server stored them, they are left out here so they do not appear twice.
 */
export function storedMessagesBeside(
  messages: readonly ChatMessage[],
  pendingQuestion: string | null,
): readonly ChatMessage[] {
  if (pendingQuestion === null) {
    return messages;
  }
  const settled = messages.filter((message) => message.status !== 'streaming');
  const last = settled[settled.length - 1];
  return last !== undefined && last.role === 'user' && last.content === pendingQuestion
    ? settled.slice(0, -1)
    : settled;
}

/** One line about today's use of the model that answers questions, or `null`. */
export function chatUsageText(usage: AiUsage): string | null {
  if (!usage.configured) {
    return 'AI features are off on this server: no AI key is configured.';
  }
  const fast = usage.roles.find((role) => role.role === 'fast');
  if (fast === undefined) {
    return null;
  }
  const used = `AI usage today: ${fast.requestsToday.toLocaleString()} of ${fast.limits.requestsPerDay.toLocaleString()} chat requests (a question uses one or two)`;
  return fast.blockedUntil === null
    ? `${used} · resets ${formatDateTime(usage.resetsAt)}`
    : `${used} · paused by the AI service until ${formatDateTime(fast.blockedUntil)}`;
}
