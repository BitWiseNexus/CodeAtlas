/**
 * How text is prepared for the embedding model. `gemini-embedding-2` takes no task
 * parameter: what a text is for is said in the text itself, with the prefixes Google
 * documents. Documents and queries must use the matching pair, or the vectors of one
 * are not near the vectors of the other.
 */

/**
 * Longest text sent for one embedding. The model reads 8,192 tokens; dense code can come
 * close to three characters a token, so this stays well under it.
 */
export const MAX_EMBEDDING_CHARACTERS = 20_000;

/** One line, no separators of the prefix format in it. */
function oneLine(value: string): string {
  return value.replace(/[\r\n|]+/g, ' ').trim();
}

function bounded(text: string): string {
  return text.length <= MAX_EMBEDDING_CHARACTERS ? text : text.slice(0, MAX_EMBEDDING_CHARACTERS);
}

/** A piece of the repository, to be found later. `title` says where it is from. */
export function documentText(title: string | null, body: string): string {
  const name = title === null ? '' : oneLine(title);
  return bounded(`title: ${name === '' ? 'none' : name} | text: ${body}`);
}

/** What someone is looking for in code. */
export function codeQueryText(query: string): string {
  return bounded(`task: code retrieval | query: ${query}`);
}

/** The estimate used everywhere a token count is needed before the service gives one. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
