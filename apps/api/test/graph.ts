import type { ImportDraft, ReferenceResolution } from '../src/modules/graph/bindings.js';
import type { ReferenceDraft } from '../src/modules/graph/extract.js';
import { createReferenceResolver, type ModelFile } from '../src/modules/graph/references.js';
import {
  createImportResolver,
  isScriptConfig,
  type ImportTarget,
} from '../src/modules/graph/resolve.js';
import { parseFile, type ExtractedSymbol } from '../src/modules/parsing/index.js';

export interface AnalysedReference extends ReferenceDraft {
  /** `path#qualifiedName` of the symbol the name stands for, or null. */
  target: string | null;
  resolution: ReferenceResolution;
}

export interface AnalysedFile {
  path: string;
  symbols: ExtractedSymbol[];
  dependencies: (ImportDraft & ImportTarget)[];
  references: AnalysedReference[];
}

/**
 * Parses a repository given as `path → text` and works out its edges in memory, the way an
 * index run does for a repository indexed for the first time. No database is involved.
 */
export async function analyseRepository(sources: Record<string, string>): Promise<AnalysedFile[]> {
  const paths = Object.keys(sources).sort();
  const configs = new Map(
    paths.filter(isScriptConfig).map((path) => [path, sources[path] ?? ''] as const),
  );
  const resolveImport = createImportResolver({ paths: new Set(paths), configs });

  const analysed: AnalysedFile[] = [];
  const references = new Map<string, ReferenceDraft[]>();
  const names = new Map<string, string>();
  for (const path of paths) {
    const parsed = await parseFile(path, new TextEncoder().encode(sources[path] ?? ''));
    if (parsed.parseStatus !== 'parsed') {
      continue;
    }
    parsed.symbols.forEach((symbol, index) => {
      names.set(`${path}#${String(index)}`, `${path}#${symbol.qualifiedName}`);
    });
    references.set(path, parsed.references);
    analysed.push({
      path,
      symbols: parsed.symbols,
      dependencies: parsed.imports.map((draft) => ({ ...draft, ...resolveImport(path, draft) })),
      references: [],
    });
  }

  const model: ModelFile[] = analysed.map((file) => ({
    path: file.path,
    symbols: file.symbols.map((symbol, index) => ({
      id: `${file.path}#${String(index)}`,
      name: symbol.name,
      kind: symbol.kind,
      isExported: symbol.isExported,
      parentId: symbol.parent === null ? null : `${file.path}#${String(symbol.parent)}`,
    })),
    imports: file.dependencies,
  }));
  const resolver = createReferenceResolver(model);
  for (const file of analysed) {
    file.references = (references.get(file.path) ?? []).map((reference) => {
      const resolved = resolver.resolve(file.path, {
        sourceSymbolId:
          reference.symbol === null ? null : `${file.path}#${String(reference.symbol)}`,
        name: reference.name,
        kind: reference.kind,
      });
      return {
        ...reference,
        target:
          resolved.targetSymbolId === null ? null : (names.get(resolved.targetSymbolId) ?? '?'),
        resolution: resolved.resolution,
      };
    });
  }
  return analysed;
}

/** A readable account of every edge, kept next to a fixture repository as its golden file. */
export function describeEdges(files: readonly AnalysedFile[]): string {
  const lines: string[] = [];
  for (const file of files) {
    lines.push(file.path);
    for (const dependency of file.dependencies) {
      const target =
        dependency.targetPath ??
        (dependency.isExternal ? `package ${dependency.externalPackage ?? '(none)'}` : 'nowhere');
      const names =
        dependency.importedNames.length === 0 ? '' : ` {${dependency.importedNames.join(', ')}}`;
      lines.push(
        `  ${String(dependency.line).padStart(3)}  ${dependency.kind} '${dependency.specifier}'${names} -> ${target}`,
      );
    }
    for (const reference of file.references) {
      const source =
        reference.symbol === null
          ? '(top level)'
          : (file.symbols[reference.symbol]?.qualifiedName ?? '?');
      lines.push(
        `  ${String(reference.line).padStart(3)}  ${source}: ${reference.kind} ${reference.name} -> ${reference.target ?? '-'} (${reference.resolution})`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}
