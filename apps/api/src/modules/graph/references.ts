import type { SymbolKind } from '../parsing/extract.js';
import {
  bindingsOf,
  sourceLanguage,
  type DependencyKind,
  type ReferenceKind,
  type ReferenceResolution,
  type SourceLanguage,
} from './bindings.js';

/** A symbol as far as looking names up needs it. */
export interface ModelSymbol {
  id: string;
  name: string;
  kind: SymbolKind;
  isExported: boolean;
  parentId: string | null;
}

/** An import with the file it leads to, already resolved. */
export interface ModelImport {
  specifier: string;
  kind: DependencyKind;
  importedNames: string[];
  targetPath: string | null;
}

/** A parsed file of the repository: its symbols and its imports. */
export interface ModelFile {
  path: string;
  symbols: ModelSymbol[];
  imports: ModelImport[];
}

/** A name used somewhere in a file. */
export interface ReferenceUse {
  /** The symbol the use is written in; null outside any. */
  sourceSymbolId: string | null;
  /** As written: `helper`, `ns.helper`, `this.helper`. */
  name: string;
  kind: ReferenceKind;
}

export interface ResolvedReference {
  targetSymbolId: string | null;
  resolution: ReferenceResolution;
}

export interface ReferenceResolver {
  /** Which symbol a name used in the file at `path` stands for, and how sure that is. */
  resolve(path: string, use: ReferenceUse): ResolvedReference;
}

/** How many re-exports and imports a name is followed through before giving up. */
export const MAX_REEXPORT_DEPTH = 5;

const UNRESOLVED: ResolvedReference = { targetSymbolId: null, resolution: 'unresolved' };

const SELF_NAMES = new Set(['this', 'self', 'cls']);

const TYPE_KINDS: ReadonlySet<SymbolKind> = new Set<SymbolKind>(['interface', 'type_alias']);

/** Which kinds of symbol a use can mean when all that is known is the name. */
const NAME_MATCH_KINDS: Readonly<Record<ReferenceKind, ReadonlySet<SymbolKind>>> = {
  call: new Set<SymbolKind>(['function', 'class', 'variable']),
  instantiate: new Set<SymbolKind>(['function', 'class', 'variable']),
  extends: new Set<SymbolKind>(['function', 'class', 'variable', 'interface']),
  implements: new Set<SymbolKind>(['interface', 'class']),
  type_ref: new Set<SymbolKind>(['interface', 'type_alias', 'class', 'enum']),
};

interface Binding {
  local: string;
  imported: string;
  targetPath: string | null;
}

interface FileIndex {
  path: string;
  language: SourceLanguage;
  byId: Map<string, ModelSymbol>;
  topLevel: Map<string, ModelSymbol[]>;
  members: Map<string, ModelSymbol[]>;
  bindings: Map<string, Binding>;
  reexports: ModelImport[];
}

/** What a name can lead to on the way: a symbol, or a module whose exports are looked at next. */
type Entity = { symbol: ModelSymbol; path: string } | { symbol: null; path: string };

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) {
    map.set(key, [value]);
  } else {
    list.push(value);
  }
}

/** Of several symbols with one name, the one a use of this kind most likely means. */
function pick(
  candidates: readonly ModelSymbol[] | undefined,
  kind: ReferenceKind,
): ModelSymbol | null {
  if (candidates === undefined || candidates.length === 0) {
    return null;
  }
  const wantsType = kind === 'type_ref' || kind === 'implements';
  const score = (symbol: ModelSymbol) =>
    (TYPE_KINDS.has(symbol.kind) === wantsType ? 2 : 0) + (symbol.isExported ? 1 : 0);
  return candidates.reduce((best, symbol) => (score(symbol) > score(best) ? symbol : best));
}

/** Whether the file at `path` is the Python module called `name` (`name.py`, `name/__init__.py`). */
function isModuleNamed(path: string, name: string): boolean {
  const module = path.replace(/(?:\/__init__)?\.pyi?$/, '');
  return module === name || module.endsWith(`/${name}`);
}

/**
 * Looks names up across a repository, in the order of how much can be trusted:
 *
 * 1. `import_resolved`: the name was imported, the import leads to a file of the
 *    repository, and that file (or one it re-exports from) defines it.
 * 2. `same_file`: the file defines it itself; `this.x`/`self.x` is a member of the class
 *    the use is written in.
 * 3. `name_match`: exactly one exported symbol of the whole repository has the name.
 * 4. `unresolved`: anything else, including everything imported from a package.
 *
 * This is syntax, not type analysis: a method called on a value, an inherited member and
 * anything decided at run time is not found.
 */
export function createReferenceResolver(files: readonly ModelFile[]): ReferenceResolver {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const indexes = new Map<string, FileIndex | null>();
  /** Exported top-level symbols of the whole repository, by name. */
  const exportedByName = new Map<string, { symbol: ModelSymbol; path: string }[]>();
  for (const file of files) {
    for (const symbol of file.symbols) {
      if (symbol.parentId === null && symbol.isExported) {
        push(exportedByName, symbol.name, { symbol, path: file.path });
      }
    }
  }

  const indexOf = (path: string): FileIndex | null => {
    let index = indexes.get(path);
    if (index !== undefined) {
      return index;
    }
    const file = byPath.get(path);
    const language = sourceLanguage(path);
    if (file === undefined || language === null) {
      index = null;
    } else {
      index = {
        path,
        language,
        byId: new Map(),
        topLevel: new Map(),
        members: new Map(),
        bindings: new Map(),
        reexports: [],
      };
      for (const symbol of file.symbols) {
        index.byId.set(symbol.id, symbol);
        if (symbol.parentId === null) {
          push(index.topLevel, symbol.name, symbol);
        } else {
          push(index.members, symbol.parentId, symbol);
        }
      }
      for (const dependency of file.imports) {
        if (dependency.kind === 'reexport') {
          index.reexports.push(dependency);
        }
        for (const binding of bindingsOf(dependency, language)) {
          // The first import of a name stands; a later one with the same name is a mistake
          // in the file or a conditional import of the same thing.
          if (!index.bindings.has(binding.local)) {
            index.bindings.set(binding.local, { ...binding, targetPath: dependency.targetPath });
          }
        }
      }
    }
    indexes.set(path, index);
    return index;
  };

  /** What a module makes available under `name`: its own symbol, or one it passes on. */
  function exported(
    path: string,
    name: string,
    kind: ReferenceKind,
    depth: number,
    seen: Set<string>,
  ): Entity | null {
    const key = `${path}\n${name}`;
    const index = indexOf(path);
    if (index === null || depth > MAX_REEXPORT_DEPTH || seen.has(key)) {
      return null;
    }
    seen.add(key);

    const own = pick(index.topLevel.get(name), kind);
    if (own !== null) {
      return { symbol: own, path };
    }
    for (const reexport of index.reexports) {
      if (reexport.targetPath === null) {
        continue;
      }
      for (const entry of reexport.importedNames) {
        let found: Entity | null = null;
        if (entry === '*') {
          // `export *` passes on every name but the default.
          found =
            name === 'default' ? null : exported(reexport.targetPath, name, kind, depth + 1, seen);
        } else if (entry === `* as ${name}`) {
          found = { symbol: null, path: reexport.targetPath };
        } else if (entry === name) {
          found = exported(reexport.targetPath, name, kind, depth + 1, seen);
        } else if (entry.endsWith(` as ${name}`)) {
          const original = entry.slice(0, -` as ${name}`.length);
          found = exported(reexport.targetPath, original, kind, depth + 1, seen);
        }
        if (found !== null) {
          return found;
        }
      }
    }
    // A name a module imported is a name of that module: always in Python, and in
    // JavaScript when it is exported in a statement of its own.
    const binding = index.bindings.get(name);
    return binding === undefined ? null : fromBinding(index, binding, kind, depth + 1, seen);
  }

  /** What an imported name stands for. */
  function fromBinding(
    importer: FileIndex,
    binding: Binding,
    kind: ReferenceKind,
    depth: number,
    seen: Set<string>,
  ): Entity | null {
    const target = binding.targetPath;
    if (target === null) {
      return null;
    }
    if (binding.imported === '*') {
      return { symbol: null, path: target };
    }
    if (binding.imported === 'default') {
      const marked = exported(target, 'default', kind, depth, seen);
      if (marked !== null) {
        return marked;
      }
      // Which symbol a module exports by default is not recorded. It is usually the one
      // the importer names it after, or the only one the module exports.
      const index = indexOf(target);
      const sameName = pick(index?.topLevel.get(binding.local), kind);
      if (sameName !== null) {
        return { symbol: sameName, path: target };
      }
      const all = [...(index?.topLevel.values() ?? [])]
        .flat()
        .filter((symbol) => symbol.isExported);
      const only = all.length === 1 ? all[0] : undefined;
      return only === undefined ? { symbol: null, path: target } : { symbol: only, path: target };
    }
    const found = exported(target, binding.imported, kind, depth, seen);
    if (found !== null) {
      return found;
    }
    // `from package import module`: the name is the module itself.
    return importer.language === 'python' && isModuleNamed(target, binding.imported)
      ? { symbol: null, path: target }
      : null;
  }

  /** Follows the parts of a dotted name after its first; only a symbol is a result. */
  function walk(
    start: Entity | null,
    parts: readonly string[],
    kind: ReferenceKind,
  ): ModelSymbol | null {
    let entity = start;
    for (const part of parts) {
      if (entity === null) {
        return null;
      }
      if (entity.symbol === null) {
        entity = exported(entity.path, part, kind, 0, new Set());
      } else {
        const member = pick(
          indexOf(entity.path)
            ?.members.get(entity.symbol.id)
            ?.filter((symbol) => symbol.name === part),
          kind,
        );
        entity = member === null ? null : { symbol: member, path: entity.path };
      }
    }
    return entity?.symbol ?? null;
  }

  return {
    resolve(path, use) {
      const index = indexOf(path);
      if (index === null) {
        return UNRESOLVED;
      }
      const parts = use.name.split('.');
      const head = parts[0] ?? use.name;

      if (SELF_NAMES.has(head)) {
        const source = use.sourceSymbolId === null ? undefined : index.byId.get(use.sourceSymbolId);
        const owner =
          source?.kind === 'class'
            ? source
            : source?.parentId == null
              ? undefined
              : index.byId.get(source.parentId);
        const member =
          owner?.kind === 'class' && parts.length === 2
            ? pick(
                index.members.get(owner.id)?.filter((symbol) => symbol.name === parts[1]),
                use.kind,
              )
            : null;
        return member === null
          ? UNRESOLVED
          : { targetSymbolId: member.id, resolution: 'same_file' };
      }

      // The longest imported name the use starts with: Python binds `a.b` as a whole.
      let binding: Binding | undefined;
      let bound = 0;
      for (let length = parts.length; length >= 1; length -= 1) {
        binding = index.bindings.get(parts.slice(0, length).join('.'));
        if (binding !== undefined) {
          bound = length;
          break;
        }
      }
      if (binding !== undefined) {
        const entity = fromBinding(index, binding, use.kind, 0, new Set());
        const symbol = walk(entity, parts.slice(bound), use.kind);
        return symbol === null
          ? UNRESOLVED
          : { targetSymbolId: symbol.id, resolution: 'import_resolved' };
      }

      const own = pick(index.topLevel.get(head), use.kind);
      if (own !== null) {
        const symbol = walk({ symbol: own, path }, parts.slice(1), use.kind);
        return symbol === null
          ? UNRESOLVED
          : { targetSymbolId: symbol.id, resolution: 'same_file' };
      }

      if (parts.length === 1) {
        const candidates = (exportedByName.get(head) ?? []).filter(
          (candidate) =>
            candidate.path !== path && NAME_MATCH_KINDS[use.kind].has(candidate.symbol.kind),
        );
        const only = candidates.length === 1 ? candidates[0] : undefined;
        if (only !== undefined) {
          return { targetSymbolId: only.symbol.id, resolution: 'name_match' };
        }
      }
      return UNRESOLVED;
    },
  };
}
