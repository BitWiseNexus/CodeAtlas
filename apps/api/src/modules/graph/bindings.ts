/** How an import is written. */
export type DependencyKind = 'import' | 'require' | 'dynamic_import' | 'reexport';

/** What a use of a name does with it. */
export type ReferenceKind = 'call' | 'instantiate' | 'extends' | 'implements' | 'type_ref';

/** How sure the link from a use to its target is, best first. */
export type ReferenceResolution = 'import_resolved' | 'same_file' | 'name_match' | 'unresolved';

/**
 * One import as it is written in a file: a whole statement in JavaScript and TypeScript,
 * one module of an `import a, b` or one name of a `from m import a, b` in Python (each
 * name of a Python `from` import may lead to a different file).
 */
export interface ImportDraft {
  /** The module name as written: `./x.js`, `react`, `pkg.mod`, `..sibling`. */
  specifier: string;
  kind: DependencyKind;
  /** As written: `name`, `name as local`, `default as local`, `* as local`, `*`. */
  importedNames: string[];
  /** 1-based line the statement starts on. */
  line: number;
}

/** A local name an import makes available, and what it stands for in the imported module. */
export interface ImportBinding {
  local: string;
  /** An exported name, `default`, or `*` for the module as a whole. */
  imported: string;
}

export type SourceLanguage = 'python' | 'script';

const SCRIPT_EXTENSIONS = new Set(['ts', 'mts', 'cts', 'tsx', 'js', 'jsx', 'mjs', 'cjs']);

/** Which family of import rules applies to a file, by its extension; null if none does. */
export function sourceLanguage(path: string): SourceLanguage | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  const extension = name.slice(dot + 1).toLowerCase();
  if (extension === 'py' || extension === 'pyi') {
    return 'python';
  }
  return SCRIPT_EXTENSIONS.has(extension) ? 'script' : null;
}

const ALIASED = /^(.+) as (.+)$/;

/**
 * The local names an import binds. A re-export and a dynamic import bind none; neither
 * does `import *`, whose names cannot be known from the importing file.
 */
export function bindingsOf(
  draft: Pick<ImportDraft, 'specifier' | 'kind' | 'importedNames'>,
  language: SourceLanguage,
): ImportBinding[] {
  if (draft.kind === 'reexport' || draft.kind === 'dynamic_import') {
    return [];
  }
  if (draft.importedNames.length === 0) {
    // Python's `import a.b.c` makes the module available under its full dotted name.
    return language === 'python' && draft.kind === 'import'
      ? [{ local: draft.specifier, imported: '*' }]
      : [];
  }
  const bindings: ImportBinding[] = [];
  for (const entry of draft.importedNames) {
    if (entry === '*') {
      continue;
    }
    const aliased = ALIASED.exec(entry);
    if (aliased === null) {
      bindings.push({ local: entry, imported: entry });
    } else {
      bindings.push({ local: aliased[2] ?? entry, imported: aliased[1] ?? entry });
    }
  }
  return bindings;
}
