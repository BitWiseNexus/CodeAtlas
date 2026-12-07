import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser, Query } from 'web-tree-sitter';

/** The grammars CodeAtlas parses with. TSX is a grammar of its own; JSX is part of JavaScript. */
export type GrammarName = 'typescript' | 'tsx' | 'javascript' | 'python';

const GRAMMAR_BY_EXTENSION: Readonly<Record<string, GrammarName>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  pyi: 'python',
};

/** TSX shares TypeScript's node types, so it shares its query file. */
const QUERY_FILE: Readonly<Record<GrammarName, string>> = {
  typescript: 'typescript.scm',
  tsx: 'typescript.scm',
  javascript: 'javascript.scm',
  python: 'python.scm',
};

/** What the dependency graph reads; JSX patterns only for the grammars that know JSX. */
const GRAPH_QUERY_FILES: Readonly<Record<GrammarName, readonly string[]>> = {
  typescript: ['typescript.scm'],
  tsx: ['typescript.scm', 'jsx.scm'],
  javascript: ['javascript.scm', 'jsx.scm'],
  python: ['python.scm'],
};

export interface LoadedGrammar {
  name: GrammarName;
  parser: Parser;
  /** Definitions, for symbols and chunks. */
  query: Query;
  /** Imports and uses of names, for the dependency graph. */
  graphQuery: Query;
}

/** The grammar for a file, by its extension, or null when CodeAtlas has none for it. */
export function grammarForPath(filePath: string): GrammarName | null {
  const name = filePath.slice(filePath.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  return GRAMMAR_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null;
}

let runtime: Promise<void> | null = null;
const grammars = new Map<GrammarName, Promise<LoadedGrammar>>();

/** The prebuilt grammars ship in an npm package; nothing is compiled or downloaded. */
function grammarFile(name: GrammarName): string {
  const require = createRequire(import.meta.url);
  const directory = path.dirname(require.resolve('@vscode/tree-sitter-wasm'));
  return path.join(directory, `tree-sitter-${name}.wasm`);
}

async function load(name: GrammarName): Promise<LoadedGrammar> {
  runtime ??= Parser.init();
  await runtime;

  const [grammar, querySource, ...graphSources] = await Promise.all([
    readFile(grammarFile(name)),
    readFile(new URL(`./queries/${QUERY_FILE[name]}`, import.meta.url), 'utf8'),
    ...GRAPH_QUERY_FILES[name].map((file) =>
      readFile(new URL(`../graph/queries/${file}`, import.meta.url), 'utf8'),
    ),
  ]);
  const language = await Language.load(grammar);
  const parser = new Parser();
  parser.setLanguage(language);
  return {
    name,
    parser,
    query: new Query(language, querySource),
    graphQuery: new Query(language, graphSources.join('\n')),
  };
}

/**
 * Loads a grammar with its parser and compiled query, once per process. A grammar that
 * cannot be loaded stays failed: its files are chunked without a parser instead of
 * retrying the load for every one of them.
 */
export function loadGrammar(name: GrammarName): Promise<LoadedGrammar> {
  let loaded = grammars.get(name);
  if (loaded === undefined) {
    loaded = load(name);
    grammars.set(name, loaded);
  }
  return loaded;
}
