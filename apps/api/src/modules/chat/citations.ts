import type { ChatCitation } from '@codeatlas/shared';

/** `[S1]`, and the grouped form `[S1, S3]`, with the space before it if there is one. */
const MARKER = /( ?)\[(S\d+(?:\s*,\s*S\d+)*)\]/g;

export interface ValidatedAnswer {
  /** The answer with every citation of a source that was not provided removed. */
  content: string;
  /** The provided sources it cites, in the order it first cites them. */
  citations: ChatCitation[];
  /** True when it cites at least one provided source. */
  grounded: boolean;
}

/**
 * Checks an answer's citations against the sources that were sent (`AI_AND_RAG.md` §10).
 * A marker naming only unknown sources is removed; a group keeps its known ones. Paths
 * and lines come from the sources, never from the model's text.
 */
export function validateCitations(
  answer: string,
  sources: readonly ChatCitation[],
): ValidatedAnswer {
  const byRef = new Map(sources.map((source) => [source.ref, source]));
  const cited = new Map<string, ChatCitation>();
  const content = answer.replace(MARKER, (_marker, space: string, list: string) => {
    const known = list
      .split(',')
      .map((ref) => ref.trim())
      .filter((ref) => byRef.has(ref));
    if (known.length === 0) {
      return '';
    }
    for (const ref of known) {
      const source = byRef.get(ref);
      if (source !== undefined && !cited.has(ref)) {
        cited.set(ref, {
          ref: source.ref,
          chunkId: source.chunkId,
          path: source.path,
          startLine: source.startLine,
          endLine: source.endLine,
        });
      }
    }
    return `${space}${known.map((ref) => `[${ref}]`).join('')}`;
  });
  const citations = [...cited.values()];
  return { content, citations, grounded: citations.length > 0 };
}
