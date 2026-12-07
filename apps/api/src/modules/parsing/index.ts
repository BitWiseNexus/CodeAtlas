import { chunkParsed, LineIndex, type ChunkDraft } from './chunker.js';
import type { ImportDraft } from '../graph/bindings.js';
import { extractGraphFacts, type GraphFacts, type ReferenceDraft } from '../graph/extract.js';
import { readStructure, withTree, type ExtractedSymbol } from './extract.js';
import { chunkMarkdown, chunkText, isMarkdown } from './fallback.js';
import { grammarForPath, loadGrammar } from './loader.js';
import { redactSecrets } from './redact.js';

export { CHUNKER_VERSION, type ChunkDraft, type ChunkType } from './chunker.js';
export type { ExtractedSymbol, SymbolKind } from './extract.js';

export interface ParsedFile {
  /**
   * `parsed`: read with a grammar, symbols included. `fallback`: chunked without one,
   * because CodeAtlas has no grammar for the language or the parser failed on the file.
   */
  parseStatus: 'parsed' | 'fallback';
  /** True when a grammar exists for the file and could not be used. */
  parserFailed: boolean;
  lineCount: number;
  symbols: ExtractedSymbol[];
  chunks: ChunkDraft[];
  /** How many secrets were replaced before anything else looked at the text. */
  redactions: number;
  /** The file's imports as written; where they lead is decided for the repository as a whole. */
  imports: ImportDraft[];
  /** The places where the file uses names that may be defined elsewhere. */
  references: ReferenceDraft[];
}

const NO_FACTS: GraphFacts = { imports: [], references: [] };

const decoder = new TextDecoder('utf-8');

/**
 * Turns one file into symbols, chunks and what it says about its connections to other
 * code. Depends on nothing but the path and the bytes,
 * and touches neither the database nor the network.
 *
 * Secrets are replaced first, so neither a chunk nor a signature nor a doc comment can
 * carry one. Line endings are normalised to `\n`; line numbers are unaffected.
 */
export async function parseFile(path: string, content: Uint8Array): Promise<ParsedFile> {
  const decoded = decoder.decode(content).replace(/\r\n/g, '\n');
  const { text, count: redactions } = redactSecrets(decoded);
  const index = new LineIndex(text);
  const base = { lineCount: index.count, redactions, ...NO_FACTS };

  const grammarName = grammarForPath(path);
  if (grammarName !== null) {
    try {
      const grammar = await loadGrammar(grammarName);
      // From here to the return nothing is awaited: the parser is shared.
      const { extraction, facts } = withTree(grammar, text, (root) => {
        const structure = readStructure(root, grammar, text);
        let graph = NO_FACTS;
        try {
          graph = extractGraphFacts(root, grammar, structure.symbols);
        } catch {
          // The file keeps its symbols and chunks; it only has no edges.
        }
        return { extraction: structure, facts: graph };
      });
      return {
        ...base,
        ...facts,
        parseStatus: 'parsed',
        parserFailed: false,
        symbols: extraction.symbols,
        chunks: chunkParsed(path, index, extraction),
      };
    } catch {
      // The file is still worth having: index it as plain text.
      return {
        ...base,
        parseStatus: 'fallback',
        parserFailed: true,
        symbols: [],
        chunks: chunkText(path, index),
      };
    }
  }

  return {
    ...base,
    parseStatus: 'fallback',
    parserFailed: false,
    symbols: [],
    chunks: isMarkdown(path) ? chunkMarkdown(path, index) : chunkText(path, index),
  };
}
