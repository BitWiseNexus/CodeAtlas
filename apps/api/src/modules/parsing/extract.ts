import type { Node } from 'web-tree-sitter';
import type { LoadedGrammar } from './loader.js';

export type SymbolKind =
  'function' | 'method' | 'class' | 'interface' | 'type_alias' | 'enum' | 'variable' | 'module';

export interface ExtractedSymbol {
  name: string;
  /** The name with its enclosing symbols, for example `AuthService.login`. */
  qualifiedName: string;
  kind: SymbolKind;
  /** The declaration without its body, on one line. */
  signature: string | null;
  docstring: string | null;
  /** 1-based, inclusive. Covers the whole statement; a doc comment above it is not included. */
  startLine: number;
  endLine: number;
  isExported: boolean;
  /** Index of the enclosing symbol in the same list; a parent always comes first. */
  parent: number | null;
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

/**
 * A place where a long piece of code may be cut: a statement of a body, or a member of
 * an object, array, type or enum. A long one carries the places inside itself.
 */
export interface Statement extends LineRange {
  statements: Statement[] | null;
}

/**
 * A top-level statement or a class member together with the comments and decorators
 * attached to it. Units of one body never overlap and are in source order; the chunker
 * decides what becomes of each.
 */
export interface Unit extends LineRange {
  kind: 'function' | 'class' | 'declaration' | 'other';
  /** The symbol this unit defines (the most significant one, if several). */
  symbol: number | null;
  /** For a class: the units of its body. */
  members: Unit[] | null;
  /**
   * Where the unit may be cut if it is too long for one chunk: the statements of a
   * function's body, of the callback a call is given, or the members of a literal.
   * `null` for classes (cut along `members`) and for units without such a place.
   */
  statements: Statement[] | null;
}

export interface Extraction {
  symbols: ExtractedSymbol[];
  units: Unit[];
  /** Names called or constructed, as written, with the line they appear on. */
  callees: { line: number; name: string }[];
  /** Local names bound by import statements. */
  imports: string[];
}

const SIGNATURE_LIMIT = 300;
const DOCSTRING_LIMIT = 2000;

/** Node types whose inside is a local scope: definitions in there are not symbols. */
export const FUNCTION_LIKE: ReadonlySet<string> = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'generator_function',
  'generator_function_declaration',
  'function_definition',
  'lambda',
]);

/** Node types that may sit between a definition and the body it is a statement of. */
const WRAPPERS = new Set([
  'export_statement',
  'lexical_declaration',
  'variable_declaration',
  'expression_statement',
  'ambient_declaration',
  'decorated_definition',
]);

const LEADING = new Set(['comment', 'decorator']);

const SIMPLE_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$#][\w$]*)*$/;

const SYMBOL_KINDS: ReadonlySet<string> = new Set<SymbolKind>([
  'function',
  'method',
  'class',
  'interface',
  'type_alias',
  'enum',
  'variable',
  'module',
]);

function isSymbolKind(value: string): value is SymbolKind {
  return SYMBOL_KINDS.has(value);
}

interface Definition {
  node: Node;
  kind: SymbolKind;
  name: string;
}

interface Kept {
  definition: Definition;
  symbol: ExtractedSymbol;
  index: number;
}

function startLine(node: Node): number {
  return node.startPosition.row + 1;
}

/** A node that ends at the very start of a line ends, for our purposes, on the line before. */
function endLine(node: Node): number {
  const { row, column } = node.endPosition;
  return column === 0 && row > node.startPosition.row ? row : row + 1;
}

/** The body of a definition: its own, or that of the function or class assigned to it. */
function bodyOf(node: Node): Node | null {
  const own = node.childForFieldName('body');
  if (own !== null) {
    return own;
  }
  for (const field of ['value', 'right']) {
    const inner = node.childForFieldName(field)?.childForFieldName('body');
    if (inner !== null && inner !== undefined) {
      return inner;
    }
  }
  return null;
}

/** Bodies and literals whose children are places to cut, in the supported grammars. */
const CUTTABLE = new Set([
  // JavaScript and TypeScript
  'statement_block',
  'class_body',
  'object',
  'array',
  'switch_body',
  'object_type',
  'interface_body',
  'enum_body',
  // Python
  'block',
  'dictionary',
  'list',
]);

/** Only code at least this long is looked into for further places to cut. */
const MIN_NESTED_LINES = 20;

/** The largest cuttable body inside a node, not looking inside one that was found. */
function largestCuttable(node: Node): Node | null {
  let best: Node | null = null;
  let bestLines = 0;
  const visit = (current: Node) => {
    for (const child of current.namedChildren) {
      if (CUTTABLE.has(child.type)) {
        const lines = endLine(child) - startLine(child);
        if (best === null || lines > bestLines) {
          best = child;
          bestLines = lines;
        }
      } else {
        visit(child);
      }
    }
  };
  visit(node);
  return best;
}

/**
 * The places where the code of a node may be cut: the children of the node itself if it
 * is a body, otherwise those of the largest body inside it. Comments are not places of
 * their own: one above a statement goes with it.
 */
function statementsWithin(node: Node): Statement[] | null {
  const body = CUTTABLE.has(node.type) ? node : largestCuttable(node);
  if (body === null) {
    return null;
  }
  return body.namedChildren
    .filter((child) => child.type !== 'comment')
    .map((child) => ({
      startLine: startLine(child),
      endLine: endLine(child),
      statements:
        endLine(child) - startLine(child) + 1 >= MIN_NESTED_LINES ? statementsWithin(child) : null,
    }));
}

function oneLine(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
}

function signatureOf(definition: Definition, source: string, python: boolean): string | null {
  const { node } = definition;
  let from = node;
  if (node.type === 'variable_declarator' && node.parent !== null) {
    // `const name = …`: the keyword belongs to the signature of the first declarator.
    const first = node.parent.namedChildren.find((child) => child.type === 'variable_declarator');
    if (first?.id === node.id) {
      from = node.parent;
    }
  }
  // Decorators written inside the declaration are not part of the signature.
  const firstOwn = from.children.find((child) => child.type !== 'decorator');
  const start = (firstOwn ?? from).startIndex;

  // A variable is shown with its value; everything else stops where its body begins.
  const body = definition.kind === 'variable' ? null : bodyOf(node);
  const end = body === null ? node.endIndex : body.startIndex;
  let text = oneLine(source.slice(start, end), SIGNATURE_LIMIT);
  if (python && body !== null) {
    text = text.replace(/\s*:$/, '');
  }
  return text === '' ? null : text;
}

function capDocstring(text: string): string | null {
  const cleaned = text.trim();
  if (cleaned === '') {
    return null;
  }
  return cleaned.length > DOCSTRING_LIMIT ? `${cleaned.slice(0, DOCSTRING_LIMIT - 1)}…` : cleaned;
}

/** The text of one or more comments without their markers. */
function cleanComment(text: string): string | null {
  const lines = text.split('\n').map((line) =>
    line
      .replace(/^\s*\/\*+\s?/, '')
      .replace(/\s*\*+\/\s*$/, '')
      .replace(/^\s*(?:\/\/+|#+|\*)\s?/, '')
      .trimEnd(),
  );
  return capDocstring(lines.join('\n'));
}

/** A Python docstring: the string that is the first statement of the body. */
function pythonDocstring(node: Node): string | null {
  const first = bodyOf(node)?.namedChildren.find((child) => child.type !== 'comment');
  if (first?.type !== 'expression_statement' || first.namedChildCount !== 1) {
    return null;
  }
  const literal = first.namedChildren[0];
  if (literal?.type !== 'string') {
    return null;
  }
  const content = literal.namedChildren
    .filter((child) => child.type === 'string_content')
    .map((child) => child.text)
    .join('');
  const lines = content.split('\n');
  const indents = lines
    .slice(1)
    .filter((line) => line.trim() !== '')
    .map((line) => line.length - line.trimStart().length);
  const indent = indents.length === 0 ? 0 : Math.min(...indents);
  const dedented = [lines[0] ?? '', ...lines.slice(1).map((line) => line.slice(indent))];
  return capDocstring(dedented.join('\n'));
}

/** Names a JavaScript or TypeScript module exports without `export` on the definition itself. */
function exportedNames(root: Node): Set<string> {
  const names = new Set<string>();
  for (const statement of root.namedChildren) {
    if (statement.type === 'export_statement') {
      if (statement.childForFieldName('source') !== null) {
        continue; // re-export from another module
      }
      const value = statement.childForFieldName('value');
      if (value?.type === 'identifier') {
        names.add(value.text);
      }
      for (const clause of statement.namedChildren) {
        if (clause.type !== 'export_clause') {
          continue;
        }
        for (const specifier of clause.namedChildren) {
          const name = specifier.childForFieldName('name');
          if (name !== null) {
            names.add(name.text);
          }
        }
      }
      continue;
    }

    // CommonJS: `module.exports = name`, `module.exports = { a, b: c }`, `exports.x = name`.
    const assignment =
      statement.type === 'expression_statement' ? statement.namedChildren[0] : undefined;
    if (assignment?.type !== 'assignment_expression') {
      continue;
    }
    const left = assignment.childForFieldName('left')?.text ?? '';
    const right = assignment.childForFieldName('right');
    if (right === null || !/^(?:module\.)?exports(?:\.[\w$]+)?$/.test(left)) {
      continue;
    }
    if (right.type === 'identifier') {
      names.add(right.text);
    } else if (right.type === 'object' && left === 'module.exports') {
      for (const property of right.namedChildren) {
        if (property.type === 'shorthand_property_identifier') {
          names.add(property.text);
        } else if (property.type === 'pair') {
          const value = property.childForFieldName('value');
          if (value?.type === 'identifier') {
            names.add(value.text);
          }
        }
      }
    }
  }
  return names;
}

function isPrivateMember(node: Node, name: string): boolean {
  if (name.startsWith('#')) {
    return true;
  }
  return node.namedChildren.some(
    (child) =>
      child.type === 'accessibility_modifier' &&
      (child.text === 'private' || child.text === 'protected'),
  );
}

const KIND_RANK: Readonly<Record<Unit['kind'], number>> = {
  class: 3,
  function: 2,
  declaration: 1,
  other: 0,
};

function unitKind(kind: SymbolKind): Unit['kind'] {
  if (kind === 'class') {
    return 'class';
  }
  return kind === 'function' || kind === 'method' ? 'function' : 'declaration';
}

/**
 * Reads the symbols and the statement structure out of a source file.
 *
 * Synchronous on purpose: the parser is shared by everything in the process, and nothing
 * else may use it between parsing and reading the tree. Syntax errors do not fail it;
 * Tree-sitter recovers and whatever it still recognises is returned.
 */
export function extract(grammar: LoadedGrammar, source: string): Extraction {
  return withTree(grammar, source, (root) => readStructure(root, grammar, source));
}

/**
 * Parses a source file and hands its tree to `use`, for callers that read more out of it
 * than `extract` does. The tree is gone when this returns, so `use` must not be async.
 */
export function withTree<T>(grammar: LoadedGrammar, source: string, use: (root: Node) => T): T {
  const tree = grammar.parser.parse(source);
  if (tree === null) {
    throw new Error('The parser returned no tree');
  }
  try {
    return use(tree.rootNode);
  } finally {
    tree.delete();
  }
}

/** The symbols and the statement structure of a tree that is already parsed. */
export function readStructure(root: Node, grammar: LoadedGrammar, source: string): Extraction {
  const python = grammar.name === 'python';
  const definitions = new Map<number, Definition>();
  const callees: Extraction['callees'] = [];
  const imports = new Set<string>();

  for (const match of grammar.query.matches(root)) {
    let node: Node | null = null;
    let kind: SymbolKind | null = null;
    let name: string | null = null;
    for (const capture of match.captures) {
      if (capture.name.startsWith('definition.')) {
        const captured = capture.name.slice('definition.'.length);
        node = capture.node;
        kind = isSymbolKind(captured) ? captured : null;
      } else if (capture.name === 'name') {
        name = capture.node.text;
      } else if (capture.name === 'callee') {
        const text = capture.node.text.replace(/^(?:this|self|cls)\./, '');
        if (text.length <= 80 && SIMPLE_NAME.test(text)) {
          callees.push({ line: startLine(capture.node), name: text });
        }
      } else if (capture.name === 'import.name') {
        imports.add(capture.node.text);
      }
    }
    if (node === null || kind === null) {
      continue;
    }
    const existing = definitions.get(node.id);
    // A function assigned to a variable matches both patterns; the function wins.
    if (existing === undefined || existing.kind === 'variable') {
      definitions.set(node.id, { node, kind, name: name ?? 'default' });
    }
  }

  const exported = python ? new Set<string>() : exportedNames(root);
  const symbols: ExtractedSymbol[] = [];
  /** Kept classes and namespaces by the ID of their body node. */
  const bodyOwners = new Map<number, Kept>();
  /** Kept symbols by the ID of the statement that holds them. */
  const anchored = new Map<number, Kept[]>();

  // Outer definitions first, so a parent is always decided before its children.
  const ordered = [...definitions.values()].sort(
    (a, b) => a.node.startIndex - b.node.startIndex || b.node.endIndex - a.node.endIndex,
  );

  for (const definition of ordered) {
    const { node } = definition;

    // Climb to the enclosing class or namespace body, or to the top of the file. `anchor`
    // ends up as the statement of that body which holds the definition.
    let parent: Kept | null = null;
    let anchor: Node = node;
    let direct = true;
    let local = false;
    let wrappedInExport = node.type === 'export_statement';
    let cursor = node.parent;
    while (cursor !== null && cursor.id !== root.id) {
      const owner = bodyOwners.get(cursor.id);
      if (owner !== undefined) {
        parent = owner;
        break;
      }
      // Inside a function, or inside another definition but not in its body: a local.
      if (definitions.has(cursor.id) || FUNCTION_LIKE.has(cursor.type)) {
        local = true;
        break;
      }
      if (!WRAPPERS.has(cursor.type)) {
        direct = false;
      }
      if (cursor.type === 'export_statement') {
        wrappedInExport = true;
      }
      anchor = cursor;
      cursor = cursor.parent;
    }
    if (local || !direct) {
      continue;
    }

    let kind = definition.kind;
    if (parent === null) {
      if (kind === 'method') {
        continue; // a method of an object literal, not of a class
      }
    } else if (parent.symbol.kind === 'class') {
      if (kind === 'function') {
        kind = 'method';
      }
      if (kind !== 'method' && kind !== 'class') {
        continue;
      }
    }

    let isExported: boolean;
    if (python) {
      const isPublic = !definition.name.startsWith('_') || /^__\w+__$/.test(definition.name);
      isExported = isPublic && (parent === null || parent.symbol.isExported);
    } else if (parent === null) {
      isExported =
        wrappedInExport || node.type === 'assignment_expression' || exported.has(definition.name);
    } else if (parent.symbol.kind === 'class') {
      isExported = parent.symbol.isExported && !isPrivateMember(node, definition.name);
    } else {
      isExported = parent.symbol.isExported && wrappedInExport;
    }

    // In JavaScript and TypeScript a variable is a symbol only where other files can see it.
    if (kind === 'variable' && !python && !isExported) {
      continue;
    }

    const symbol: ExtractedSymbol = {
      name: definition.name,
      qualifiedName:
        parent === null ? definition.name : `${parent.symbol.qualifiedName}.${definition.name}`,
      kind,
      signature: signatureOf({ ...definition, kind }, source, python),
      docstring: python ? pythonDocstring(node) : null,
      startLine: startLine(anchor),
      endLine: Math.max(endLine(anchor), startLine(anchor)),
      isExported,
      parent: parent === null ? null : parent.index,
    };
    const entry: Kept = { definition, symbol, index: symbols.length };
    symbols.push(symbol);
    if (kind === 'class' || kind === 'module') {
      const body = bodyOf(node);
      if (body !== null) {
        bodyOwners.set(body.id, entry);
      }
    }
    const list = anchored.get(anchor.id);
    if (list === undefined) {
      anchored.set(anchor.id, [entry]);
    } else {
      list.push(entry);
    }
  }

  /** Turns the statements of a body into units, attaching leading comments and decorators. */
  function unitsOf(body: Node): Unit[] {
    const units: Unit[] = [];
    let leading: Node[] = [];

    const push = (unit: Unit) => {
      const previous = units[units.length - 1];
      if (previous !== undefined && unit.startLine <= previous.endLine) {
        // Two statements share a line: they can only be one unit.
        previous.endLine = Math.max(previous.endLine, unit.endLine);
        if (KIND_RANK[unit.kind] > KIND_RANK[previous.kind]) {
          previous.kind = unit.kind;
          previous.symbol = unit.symbol;
          previous.members = unit.members;
          previous.statements = unit.statements;
        }
        return;
      }
      units.push(unit);
    };

    /** Comments that belong to no statement are code like any other. */
    const pushLoose = (nodes: readonly Node[]) => {
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (first !== undefined && last !== undefined) {
        push({
          startLine: startLine(first),
          endLine: endLine(last),
          kind: 'other',
          symbol: null,
          members: null,
          statements: null,
        });
      }
    };

    for (const child of body.namedChildren) {
      if (LEADING.has(child.type)) {
        leading.push(child);
        continue;
      }

      const defined = (anchored.get(child.id) ?? [])
        .slice()
        .sort((a, b) => KIND_RANK[unitKind(b.symbol.kind)] - KIND_RANK[unitKind(a.symbol.kind)]);
      const primary = defined[0];

      // Comments and decorators directly above belong to the statement.
      const previousEnd = units[units.length - 1]?.endLine ?? 0;
      let start = startLine(child);
      let attached = leading.length;
      while (attached > 0) {
        const candidate = leading[attached - 1];
        if (
          candidate === undefined ||
          start - endLine(candidate) > 1 ||
          // A comment trailing the previous statement on its line stays with that statement.
          startLine(candidate) <= previousEnd
        ) {
          break;
        }
        start = startLine(candidate);
        attached -= 1;
      }
      const comments = leading.slice(attached).filter((node) => node.type === 'comment');
      pushLoose(leading.slice(0, attached));
      leading = [];

      if (primary !== undefined && primary.symbol.docstring === null && comments.length > 0) {
        // A doc block right above the declaration is the documentation; otherwise the
        // run of line comments above it is.
        const nearest = comments[comments.length - 1];
        const documentation =
          nearest !== undefined && nearest.text.startsWith('/**') ? [nearest] : comments;
        primary.symbol.docstring = cleanComment(documentation.map((node) => node.text).join('\n'));
      }

      const kind = primary === undefined ? 'other' : unitKind(primary.symbol.kind);
      let members: Unit[] | null = null;
      let statements: Statement[] | null = null;
      const inner = primary === undefined ? null : bodyOf(primary.definition.node);
      if (
        primary !== undefined &&
        inner !== null &&
        (primary.symbol.kind === 'class' || primary.symbol.kind === 'module')
      ) {
        // Walked for namespaces too, so that their members get their doc comments.
        const built = unitsOf(inner);
        members = primary.symbol.kind === 'class' ? built : null;
      } else if (kind === 'function' && inner !== null) {
        statements = statementsWithin(inner);
      } else if (endLine(child) - startLine(child) + 1 >= MIN_NESTED_LINES) {
        // A long declaration or loose statement: a call given a callback, a large literal.
        statements = statementsWithin(child);
      }

      push({
        startLine: start,
        endLine: Math.max(endLine(child), start),
        kind,
        symbol: primary === undefined ? null : primary.index,
        members,
        statements,
      });
    }
    pushLoose(leading);
    return units;
  }

  return { symbols, units: unitsOf(root), callees, imports: [...imports] };
}
