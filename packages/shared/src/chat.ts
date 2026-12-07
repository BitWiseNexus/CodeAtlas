import { z } from 'zod';
import { directoryPathSchema } from './code.js';

const NULL_BYTE = String.fromCharCode(0);

/** Longest question one chat message may hold. */
export const CHAT_MESSAGE_MAX_LENGTH = 4000;
/** Longest title a chat session may have. */
export const CHAT_TITLE_MAX_LENGTH = 200;
/** The title of a session that has not been asked anything yet and was not renamed. */
export const DEFAULT_CHAT_TITLE = 'New chat';

/** Text a user types: trimmed, not empty, no null byte (PostgreSQL cannot store one). */
function userText(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !value.includes(NULL_BYTE), 'must not contain a null byte');
}

/**
 * Which part of the repository a chat looks at. Only a path prefix so far: a directory or
 * one file, compared literally, like the search filter of the same name.
 */
export const chatScopeSchema = z.strictObject({
  pathPrefix: directoryPathSchema,
});
export type ChatScope = z.infer<typeof chatScopeSchema>;

export const createChatSessionBodySchema = z.strictObject({
  scope: chatScopeSchema.optional(),
});
export type CreateChatSessionBody = z.infer<typeof createChatSessionBodySchema>;

export const renameChatSessionBodySchema = z.strictObject({
  title: userText(CHAT_TITLE_MAX_LENGTH),
});
export type RenameChatSessionBody = z.infer<typeof renameChatSessionBodySchema>;

export const chatSessionsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** The `nextCursor` of the previous page. */
  cursor: z.uuid().optional(),
});
export type ChatSessionsQuery = z.infer<typeof chatSessionsQuerySchema>;

export const chatMessageBodySchema = z.strictObject({
  content: userText(CHAT_MESSAGE_MAX_LENGTH),
  /** Replaces the session's scope for this question only. */
  scope: chatScopeSchema.optional(),
});
export type ChatMessageBody = z.infer<typeof chatMessageBodySchema>;

export const chatRoleSchema = z.enum(['user', 'assistant']);
export type ChatRole = z.infer<typeof chatRoleSchema>;

/**
 * - `streaming`: the answer is still being written.
 * - `complete`: the answer is whole.
 * - `error`: the answer broke off (the AI service failed, or the client went away); what
 *   was written until then is kept.
 */
export const messageStatusSchema = z.enum(['streaming', 'complete', 'error']);
export type MessageStatus = z.infer<typeof messageStatusSchema>;

/**
 * A source an answer may cite. Path and lines are copied from the index when the question
 * is asked, so a citation stays readable after the repository is indexed again.
 */
export const chatCitationSchema = z.object({
  /** `S1`, `S2`, ... as the answer cites it. */
  ref: z.string().regex(/^S[1-9]\d*$/),
  /** The first chunk of the source. It may no longer exist after a later index run. */
  chunkId: z.uuid(),
  path: z.string(),
  /** 1-based, inclusive. */
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type ChatCitation = z.infer<typeof chatCitationSchema>;

/** A source as the `sources` event lists it: a citation, and the symbol where there is one. */
export const chatSourceSchema = chatCitationSchema.extend({
  /** Qualified names of the symbols the source belongs to, joined by `, `. */
  symbol: z.string().nullable(),
});
export type ChatSource = z.infer<typeof chatSourceSchema>;

export const chatSessionSchema = z.object({
  id: z.uuid(),
  repositoryId: z.uuid(),
  title: z.string(),
  scope: chatScopeSchema.nullable(),
  createdAt: z.iso.datetime(),
  /** When the session was created, renamed, or last asked something. */
  updatedAt: z.iso.datetime(),
});
export type ChatSession = z.infer<typeof chatSessionSchema>;

export const chatMessageSchema = z.object({
  id: z.uuid(),
  role: chatRoleSchema,
  /**
   * The question, or the answer as stored: citations of sources that were not provided
   * are removed from it. Plain text with Markdown; render it sanitized.
   */
  content: z.string(),
  status: messageStatusSchema,
  /** Answers only: the sources the answer cites, in the order it first cites them. */
  citations: z.array(chatCitationSchema),
  /** Answers only: false when the answer cites no source. `null` for questions. */
  grounded: z.boolean().nullable(),
  /** Answers only: the commit the sources were read from. */
  commitSha: z.string().nullable(),
  /** Answers only: the model that wrote it. */
  model: z.string().nullable(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  createdAt: z.iso.datetime(),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export const chatSessionDetailSchema = chatSessionSchema.extend({
  /** Oldest first. */
  messages: z.array(chatMessageSchema),
});
export type ChatSessionDetail = z.infer<typeof chatSessionDetailSchema>;

export const chatSessionResponseSchema = z.object({ data: chatSessionSchema });
export type ChatSessionResponse = z.infer<typeof chatSessionResponseSchema>;

export const chatSessionDetailResponseSchema = z.object({ data: chatSessionDetailSchema });
export type ChatSessionDetailResponse = z.infer<typeof chatSessionDetailResponseSchema>;

export const chatSessionsResponseSchema = z.object({
  data: z.array(chatSessionSchema),
  meta: z.object({ nextCursor: z.uuid().nullable() }),
});
export type ChatSessionsResponse = z.infer<typeof chatSessionsResponseSchema>;

/*
 * The events of the answer stream (`text/event-stream`), in this order: `sources` once,
 * `delta` repeated, then either `done` or `error`.
 */

export const chatSourcesEventSchema = z.array(chatSourceSchema);
export type ChatSourcesEvent = z.infer<typeof chatSourcesEventSchema>;

export const chatDeltaEventSchema = z.object({ text: z.string() });
export type ChatDeltaEvent = z.infer<typeof chatDeltaEventSchema>;

export const chatDoneEventSchema = z.object({
  messageId: z.uuid(),
  citations: z.array(chatCitationSchema),
  grounded: z.boolean(),
  /** What asking cost: the answer, and the rewriting of a follow-up question if there was one. */
  usage: z.object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  }),
});
export type ChatDoneEvent = z.infer<typeof chatDoneEventSchema>;

export const chatErrorEventSchema = z.object({ code: z.string(), message: z.string() });
export type ChatErrorEvent = z.infer<typeof chatErrorEventSchema>;
