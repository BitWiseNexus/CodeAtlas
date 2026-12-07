import type { Node } from 'web-tree-sitter';
import { FUNCTION_LIKE, type ExtractedSymbol } from '../parsing/extract.js';
import type { LoadedGrammar } from '../parsing/loader.js';
import { bindingsOf, type ImportDraft, type ReferenceKind } from './bindings.js';

/** One use of a name, once per using symbol, name and kind. */
export interface ReferenceDraft {
  /** Index of the symbol the use is written in, in the file's symbol list; null outside any. */
  symbol: number | null;
  /** The name as written: `helper`, `ns.helper`, `this.helper`. */
  name: string;
  kind: ReferenceKind;
  /** 1-based line of the first use. */
  line: number;
}

/** What a file says about its connections to other code. Nothing here is resolved yet. */
export interface GraphFacts {
  imports: ImportDraft[];
  references: ReferenceDraft[];
}

const MAX_IMPORTS_PER_FILE = 2000;
const MAX_REFERENCES_PER_FILE = 5000;
const MAX_NAME_LENGTH = 120;

const SIMPLE_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$#][\w$]*)*$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** The receivers that stand for the object a method belongs to. */
const SELF_NAMES = new Set(['this', 'self', 'cls']);

/** Names that look like uses of something and are not. */
const IGNORED_NAMES = new Set(['require', 'super']);

/** A symbol of one of these kinds has members that can be found by name. */
const CONTAINER_KINDS = new Set<ExtractedSymbol['kind']>(['class', 'module', 'enum']);

function startLine(node: Node): number {
  return node.startPosition.row + 1;
}

/** The text of a string literal without escapes or interpolation, or null if it has any. */
function literalText(node: Node | null): string | null {
  if (node?.type !== 'string') {
    return null;
  }
  const parts = node.namedChildren;
  if (parts.some((part) => part.type !== 'string_fragment')) {
    return null;
  }
  return parts.map((part) => part.text).join('');
}

function named(name: string, alias: string | null): string {
  return alias === null || alias === name ? name : `${name} as ${alias}`;
}

/** `import d, { a as b } from 'x'`, `import * as ns from 'x'`, `import x = require('x')`. */
function readImportStatement(node: Node): ImportDraft | null {
  const requireClause = node.namedChildren.find((child) => child.type === 'import_require_clause');
  if (requireClause !== undefined) {
    const specifier = literalText(requireClause.childForFieldName('source'));
    const local = requireClause.namedChildren.find((child) => child.type === 'identifier');
    if (specifier === null) {
      return null;
    }
    return {
      specifier,
      kind: 'require',
      importedNames: local === undefined ? [] : [`* as ${local.text}`],
      line: startLine(node),
    };
  }

  const specifier = literalText(node.childForFieldName('source'));
  if (specifier === null) {
    return null;
  }
  const importedNames: string[] = [];
  const clause = node.namedChildren.find((child) => child.type === 'import_clause');
  for (const part of clause?.namedChildren ?? []) {
    if (part.type === 'identifier') {
      importedNames.push(`default as ${part.text}`);
    } else if (part.type === 'namespace_import') {
      const local = part.namedChildren.find((child) => child.type === 'identifier');
      if (local !== undefined) {
        importedNames.push(`* as ${local.text}`);
      }
    } else if (part.type === 'named_imports') {
      for (const specifierNode of part.namedChildren) {
        const name = specifierNode.childForFieldName('name');
        if (specifierNode.type !== 'import_specifier' || name?.type !== 'identifier') {
          continue;
        }
        importedNames.push(
          named(name.text, specifierNode.childForFieldName('alias')?.text ?? null),
        );
      }
    }
  }
  return { specifier, kind: 'import', importedNames, line: startLine(node) };
}

/** `export { a as b } from 'x'`, `export * from 'x'`, `export * as ns from 'x'`. */
function readReexport(node: Node): ImportDraft | null {
  const specifier = literalText(node.childForFieldName('source'));
  if (specifier === null) {
    return null;
  }
  const importedNames: string[] = [];
  for (const part of node.namedChildren) {
    if (part.type === 'export_clause') {
      for (const specifierNode of part.namedChildren) {
        const name = specifierNode.childForFieldName('name');
        if (specifierNode.type !== 'export_specifier' || name?.type !== 'identifier') {
          continue;
        }
        importedNames.push(
          named(name.text, specifierNode.childForFieldName('alias')?.text ?? null),
        );
      }
    } else if (part.type === 'namespace_export') {
      const local = part.namedChildren.find((child) => child.type === 'identifier');
      if (local !== undefined) {
        importedNames.push(`* as ${local.text}`);
      }
    }
  }
  const hasClause = node.namedChildren.some(
    (part) => part.type === 'export_clause' || part.type === 'namespace_export',
  );
  return {
    specifier,
    kind: 'reexport',
    importedNames: hasClause ? importedNames : ['*'],
    line: startLine(node),
  };
}

/** The first argument of `require('x')` or `import('x')`. */
function firstArgument(call: Node): string | null {
  return literalText(call.childForFieldName('arguments')?.namedChildren[0] ?? null);
}

/** `const x = require('x')`, `const { a, b: c } = require('x')`, or a bare `require('x')`. */
function readRequire(call: Node): ImportDraft | null {
  const specifier = firstArgument(call);
  if (specifier === null) {
    return null;
  }
  const importedNames: string[] = [];
  const declarator = call.parent;
  if (
    declarator?.type === 'variable_declarator' &&
    declarator.childForFieldName('value')?.id === call.id
  ) {
    const target = declarator.childForFieldName('name');
    if (target?.type === 'identifier') {
      importedNames.push(`* as ${target.text}`);
    } else if (target?.type === 'object_pattern') {
      for (const property of target.namedChildren) {
        if (property.type === 'shorthand_property_identifier_pattern') {
          importedNames.push(property.text);
        } else if (property.type === 'pair_pattern') {
          const key = property.childForFieldName('key');
          const value = property.childForFieldName('value');
          if (key?.type === 'property_identifier' && value?.type === 'identifier') {
            importedNames.push(named(key.text, value.text));
          }
        }
      }
    }
  }
  return { specifier, kind: 'require', importedNames, line: startLine(call) };
}

/** `import a.b, c as d` and `from .m import a as b, c`: one draft per module or name. */
function readPythonImport(node: Node): ImportDraft[] {
  const line = startLine(node);
  if (node.type === 'import_statement') {
    const drafts: ImportDraft[] = [];
    for (const item of node.childrenForFieldName('name')) {
      if (item.type === 'dotted_name') {
        drafts.push({ specifier: item.text, kind: 'import', importedNames: [], line });
      } else if (item.type === 'aliased_import') {
        const module = item.childForFieldName('name');
        const alias = item.childForFieldName('alias');
        if (module !== null && alias !== null) {
          drafts.push({
            specifier: module.text,
            kind: 'import',
            importedNames: [`* as ${alias.text}`],
            line,
          });
        }
      }
    }
    return drafts;
  }

  const module = node.childForFieldName('module_name');
  // `from __future__ import …` changes how the file is read; it imports nothing.
  if (module === null || module.text === '__future__') {
    return [];
  }
  const specifier = module.text.replace(/\s+/g, '');
  if (node.namedChildren.some((child) => child.type === 'wildcard_import')) {
    return [{ specifier, kind: 'import', importedNames: ['*'], line }];
  }
  const drafts: ImportDraft[] = [];
  for (const item of node.childrenForFieldName('name')) {
    if (item.type === 'dotted_name') {
      drafts.push({ specifier, kind: 'import', importedNames: [item.text], line });
    } else if (item.type === 'aliased_import') {
      const name = item.childForFieldName('name');
      const alias = item.childForFieldName('alias');
      if (name !== null && alias !== null) {
        drafts.push({
          specifier,
          kind: 'import',
          importedNames: [named(name.text, alias.text)],
          line,
        });
      }
    }
  }
  return drafts;
}

interface Site {
  node: Node;
  /** `type` and `jsx` are settled once the surroundings of the node are known. */
  kind: ReferenceKind | 'type' | 'jsx';
}

/** A type name with what it is used for, or null where it is being declared. */
function readTypeUse(node: Node): { name: string; kind: ReferenceKind } | null {
  let anchor = node;
  if (node.parent?.type === 'nested_type_identifier') {
    // `ns.Type`: taken as a whole, from its last part.
    if (node.parent.childForFieldName('name')?.id !== node.id) {
      return null;
    }
    anchor = node.parent;
  }
  let holder = anchor.parent;
  if (holder === null) {
    return null;
  }
  if (holder.type === 'generic_type' && holder.childForFieldName('name')?.id === anchor.id) {
    anchor = holder;
    holder = holder.parent;
    if (holder === null) {
      return null;
    }
  }
  const name =
    anchor.type === 'generic_type' ? (anchor.childForFieldName('name')?.text ?? '') : anchor.text;
  if (holder.type === 'implements_clause') {
    return { name, kind: 'implements' };
  }
  if (holder.type === 'extends_type_clause') {
    return { name, kind: 'extends' };
  }
  // The name of a class, interface, alias or type parameter where it is declared.
  if (holder.childForFieldName('name')?.id === anchor.id) {
    return null;
  }
  return { name, kind: 'type_ref' };
}

/**
 * Reads the imports of a file and the places where it uses names that may be defined
 * elsewhere, from a syntax tree that is already parsed. Synchronous, like everything that
 * touches the tree.
 *
 * A use is kept only if it could be looked up: a plain name that is not a parameter or a
 * local variable, or a dotted name that starts at an import, at a class, namespace or enum
 * of the file, or at `this`/`self`. `logger.info()` on a value of unknown type is not kept.
 */
export function extractGraphFacts(
  root: Node,
  grammar: LoadedGrammar,
  symbols: readonly ExtractedSymbol[],
): GraphFacts {
  const python = grammar.name === 'python';
  const imports: ImportDraft[] = [];
  const sites: Site[] = [];
  const typeParameters = new Set<string>();
  /** Names declared in a function, by the ID of the function's node; the file's own under the root's. */
  const locals = new Map<number, Set<string>>();

  const scopeOf = (start: Node | null): number => {
    for (let node = start; node !== null; node = node.parent) {
      if (FUNCTION_LIKE.has(node.type)) {
        return node.id;
      }
    }
    return root.id;
  };
  const declare = (scope: number, name: string) => {
    const names = locals.get(scope);
    if (names === undefined) {
      locals.set(scope, new Set([name]));
    } else {
      names.add(name);
    }
  };

  for (const { name, node } of grammar.graphQuery.captures(root)) {
    switch (name) {
      case 'import':
        if (python) {
          imports.push(...readPythonImport(node));
        } else {
          const draft = readImportStatement(node);
          if (draft !== null) {
            imports.push(draft);
          }
        }
        break;
      case 'reexport': {
        const draft = readReexport(node);
        if (draft !== null) {
          imports.push(draft);
        }
        break;
      }
      case 'require': {
        const draft = readRequire(node);
        if (draft !== null) {
          imports.push(draft);
        }
        break;
      }
      case 'dynamic_import': {
        const specifier = firstArgument(node);
        if (specifier !== null) {
          imports.push({
            specifier,
            kind: 'dynamic_import',
            importedNames: [],
            line: startLine(node),
          });
        }
        break;
      }
      case 'type_parameter':
        typeParameters.add(node.text);
        break;
      case 'local':
        declare(scopeOf(node.parent), node.text);
        break;
      case 'local.outer':
        // The declaration is itself a scope; its name lives in the one around it.
        declare(scopeOf(node.parent?.parent ?? null), node.text);
        break;
      case 'reference.call':
      case 'reference.instantiate':
      case 'reference.extends':
        sites.push({ node, kind: name.slice('reference.'.length) as ReferenceKind });
        break;
      case 'reference.type':
        sites.push({ node, kind: 'type' });
        break;
      case 'reference.jsx':
        sites.push({ node, kind: 'jsx' });
        break;
      default:
        break;
    }
  }

  const language = python ? 'python' : 'script';
  /** First parts of the names imports bind (`a` for Python's `import a.b`). */
  const importedHeads = new Set<string>();
  for (const draft of imports) {
    for (const binding of bindingsOf(draft, language)) {
      importedHeads.add(binding.local.split('.')[0] ?? binding.local);
    }
  }
  const ownNames = new Set<string>();
  const ownContainers = new Set<string>();
  for (const symbol of symbols) {
    if (symbol.parent === null) {
      ownNames.add(symbol.name);
      if (CONTAINER_KINDS.has(symbol.kind)) {
        ownContainers.add(symbol.name);
      }
    }
  }
  const moduleLocals = locals.get(root.id) ?? new Set<string>();

  const isLocal = (node: Node, name: string): boolean => {
    for (let current = node.parent; current !== null; current = current.parent) {
      if (FUNCTION_LIKE.has(current.type) && locals.get(current.id)?.has(name) === true) {
        return true;
      }
    }
    return false;
  };

  /** The innermost symbol whose lines include the given one. */
  const symbolAt = (line: number): number | null => {
    let best: number | null = null;
    symbols.forEach((symbol, index) => {
      if (symbol.startLine > line || symbol.endLine < line) {
        return;
      }
      const current = best === null ? undefined : symbols[best];
      if (
        current === undefined ||
        symbol.startLine > current.startLine ||
        (symbol.startLine === current.startLine && symbol.endLine <= current.endLine)
      ) {
        best = index;
      }
    });
    return best;
  };

  const found = new Map<string, ReferenceDraft>();
  for (const site of sites) {
    let name: string;
    let kind: ReferenceKind;
    if (site.kind === 'type') {
      const use = readTypeUse(site.node);
      if (use === null) {
        continue;
      }
      ({ name, kind } = use);
    } else {
      name = site.node.text.replace(/\?\./g, '.');
      kind = site.kind === 'jsx' ? 'call' : site.kind;
      // Lower-case JSX names are HTML elements.
      if (site.kind === 'jsx' && IDENTIFIER.test(name) && !/^[A-Z_$]/.test(name)) {
        continue;
      }
    }
    if (name.length > MAX_NAME_LENGTH || !SIMPLE_NAME.test(name)) {
      continue;
    }

    const parts = name.split('.');
    const head = parts[0] ?? name;
    if (IGNORED_NAMES.has(head)) {
      continue;
    }
    if (SELF_NAMES.has(head)) {
      // `this.helper()` can be looked up in the class; `this.repo.find()` cannot.
      if (parts.length !== 2) {
        continue;
      }
    } else {
      if (isLocal(site.node, head)) {
        continue;
      }
      const imported = importedHeads.has(head);
      if (parts.length > 1) {
        if (!imported && !ownContainers.has(head)) {
          continue;
        }
      } else if (!imported && !ownNames.has(head)) {
        // A type that is neither imported nor declared here is a built-in or a type
        // parameter; a value declared at the top of the file that is not a symbol is a
        // plain variable.
        if (kind === 'type_ref' || typeParameters.has(head) || moduleLocals.has(head)) {
          continue;
        }
      }
    }

    const line = startLine(site.node);
    const symbol = symbolAt(line);
    const key = `${symbol === null ? '' : String(symbol)}|${kind}|${name}`;
    const existing = found.get(key);
    if (existing === undefined) {
      found.set(key, { symbol, name, kind, line });
    } else if (line < existing.line) {
      existing.line = line;
    }
  }

  const references = [...found.values()].sort(
    (a, b) => a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  return {
    imports: imports.sort((a, b) => a.line - b.line).slice(0, MAX_IMPORTS_PER_FILE),
    references: references.slice(0, MAX_REFERENCES_PER_FILE),
  };
}
