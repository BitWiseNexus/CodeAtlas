/** Most names taken from one query. */
const MAX_IDENTIFIERS = 8;
const MAX_LENGTH = 100;

/** A name, or several joined by dots: `refreshToken`, `TokenService.refresh`, `MAX_SIZE`. */
const NAME = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g;
/** Text the user marked as literal: `in backticks` or "in double quotes". */
const QUOTED = /`([^`]+)`|"([^"]+)"/g;

/** Whether a word looks like something written in code, as opposed to a word of a question. */
function looksLikeCode(word: string): boolean {
  return (
    word.includes('_') ||
    word.includes('.') ||
    word.includes('$') ||
    // camelCase or PascalCase with at least two humps.
    /[a-z0-9][A-Z]/.test(word) ||
    // A constant in capitals; one letter or an acronym alone is not enough.
    /^[A-Z][A-Z0-9]{3,}$/.test(word)
  );
}

/**
 * The names in a search text that are worth looking up as symbols: words that look like
 * identifiers, anything in backticks or double quotes, and the whole text when it is a
 * single word. A dotted name also yields its last part, since `AuthService.login` may be
 * stored under `login`. Most specific first, without repeats.
 */
export function extractIdentifiers(query: string): string[] {
  const found: string[] = [];
  const add = (candidate: string) => {
    const name = candidate.trim();
    if (name.length >= 2 && name.length <= MAX_LENGTH && !found.includes(name)) {
      found.push(name);
    }
  };

  for (const match of query.matchAll(QUOTED)) {
    for (const name of (match[1] ?? match[2] ?? '').match(NAME) ?? []) {
      add(name);
    }
  }
  const words = query.match(NAME) ?? [];
  for (const word of words) {
    if (looksLikeCode(word)) {
      add(word);
    }
  }
  if (words.length === 1 && words[0] !== undefined && words[0] === query.trim()) {
    add(words[0]);
  }
  // The last part of a dotted name, after every name as it was written.
  for (const name of [...found]) {
    const last = name.split('.').at(-1);
    if (last !== undefined && last !== name) {
      add(last);
    }
  }
  return found.slice(0, MAX_IDENTIFIERS);
}
