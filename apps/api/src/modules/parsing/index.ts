import { chunkParsed, LineIndex, type ChunkDraft } from './chunker.js';
import { extract, type ExtractedSymbol } from './extract.js';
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
}

const decoder = new TextDecoder('utf-8');

/**
 * Turns one file into symbols and chunks. Depends on nothing but the path and the bytes,
 * and touches neither the database nor the network.
 *
 * Secrets are replaced first, so neither a chunk nor a signature nor a doc comment can
 * carry one. Line endings are normalised to `\n`; line numbers are unaffected.
 */
export async function parseFile(path: string, content: Uint8Array): Promise<ParsedFile> {
  const decoded = decoder.decode(content).replace(/\r\n/g, '\n');
  const { text, count: redactions } = redactSecrets(decoded);
  const index = new LineIndex(text);
  const base = { lineCount: index.count, redactions };

  const grammarName = grammarForPath(path);
  if (grammarName !== null) {
    try {
      const grammar = await loadGrammar(grammarName);
      // From here to the return nothing is awaited: the parser is shared.
      const extraction = extract(grammar, text);
      return {
        ...base,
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
