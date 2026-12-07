import { describe, expect, it } from 'vitest';
import type { SymbolKind } from '../parsing/extract.js';
import type { ReferenceKind } from './bindings.js';
import {
  createReferenceResolver,
  MAX_REEXPORT_DEPTH,
  type ModelFile,
  type ModelImport,
  type ModelSymbol,
} from './references.js';

/** A symbol written as `kind name`, `kind Parent.name`, with `-` in front when not exported. */
function symbolsOf(path: string, specs: string[]): ModelSymbol[] {
  return specs.map((spec) => {
    const internal = spec.startsWith('-');
    const [kind, qualified = ''] = (internal ? spec.slice(1) : spec).split(' ');
    const dot = qualified.lastIndexOf('.');
    return {
      id: `${path}#${qualified}`,
      name: dot === -1 ? qualified : qualified.slice(dot + 1),
      kind: kind as SymbolKind,
      isExported: !internal,
      parentId: dot === -1 ? null : `${path}#${qualified.slice(0, dot)}`,
    };
  });
}

/** An import written as `kind specifier {names} -> target`. */
function dependency(
  kind: ModelImport['kind'],
  importedNames: string[],
  targetPath: string | null,
): ModelImport {
  return { specifier: targetPath ?? 'somewhere', kind, importedNames, targetPath };
}

function file(path: string, symbols: string[], imports: ModelImport[] = []): ModelFile {
  return { path, symbols: symbolsOf(path, symbols), imports };
}

function lookup(files: ModelFile[]) {
  const resolver = createReferenceResolver(files);
  return (
    path: string,
    name: string,
    kind: ReferenceKind = 'call',
    within: string | null = null,
  ) => {
    const resolved = resolver.resolve(path, {
      sourceSymbolId: within === null ? null : `${path}#${within}`,
      name,
      kind,
    });
    return `${resolved.targetSymbolId ?? '-'} (${resolved.resolution})`;
  };
}

describe('names that are imported', () => {
  it('lead to the symbol of the imported file', () => {
    const resolve = lookup([
      file('a.ts', [], [dependency('import', ['helper', 'Other as Renamed'], 'b.ts')]),
      file('b.ts', ['function helper', 'class Other', 'method Other.run']),
    ]);

    expect(resolve('a.ts', 'helper')).toBe('b.ts#helper (import_resolved)');
    expect(resolve('a.ts', 'Renamed', 'instantiate')).toBe('b.ts#Other (import_resolved)');
    expect(resolve('a.ts', 'Renamed.run')).toBe('b.ts#Other.run (import_resolved)');
    // The name it has in the other file is not a name here.
    expect(resolve('a.ts', 'Other')).toBe('b.ts#Other (name_match)');
  });

  it('stay unresolved when the import leads to a package, to no file, or to no such symbol', () => {
    const resolve = lookup([
      file(
        'a.ts',
        [],
        [
          dependency('import', ['useState', '* as React'], null),
          dependency('import', ['absent'], 'b.ts'),
        ],
      ),
      file('b.ts', ['function present']),
      // A function with the same name elsewhere must not be taken for the imported one.
      file('c.ts', ['function useState', 'function absent']),
    ]);

    expect(resolve('a.ts', 'useState')).toBe('- (unresolved)');
    expect(resolve('a.ts', 'React.createElement')).toBe('- (unresolved)');
    expect(resolve('a.ts', 'absent')).toBe('- (unresolved)');
  });

  it('lead through a namespace import to the exports of the module', () => {
    const resolve = lookup([
      file('a.ts', [], [dependency('import', ['* as lib'], 'lib.ts')]),
      file('lib.ts', [
        'function run',
        'class Tool',
        'method Tool.use',
        'module shapes',
        'function shapes.area',
      ]),
    ]);

    expect(resolve('a.ts', 'lib.run')).toBe('lib.ts#run (import_resolved)');
    expect(resolve('a.ts', 'lib.Tool.use')).toBe('lib.ts#Tool.use (import_resolved)');
    expect(resolve('a.ts', 'lib.shapes.area')).toBe('lib.ts#shapes.area (import_resolved)');
    expect(resolve('a.ts', 'lib.missing')).toBe('- (unresolved)');
    // The module itself is not a symbol.
    expect(resolve('a.ts', 'lib')).toBe('- (unresolved)');
  });

  it('take a default import for the symbol named default, the one of the same name, or the only export', () => {
    const resolve = lookup([
      file(
        'a.ts',
        [],
        [
          dependency('import', ['default as anything'], 'anonymous.ts'),
          dependency('import', ['default as Button'], 'button.tsx'),
          dependency('import', ['default as Whatever'], 'single.ts'),
          dependency('import', ['default as Unclear'], 'several.ts'),
        ],
      ),
      file('anonymous.ts', ['function default', 'function other']),
      file('button.tsx', ['function Button', 'function helper']),
      file('single.ts', ['class Only', '-function internal']),
      file('several.ts', ['function one', 'function two']),
    ]);

    expect(resolve('a.ts', 'anything')).toBe('anonymous.ts#default (import_resolved)');
    expect(resolve('a.ts', 'Button')).toBe('button.tsx#Button (import_resolved)');
    expect(resolve('a.ts', 'Whatever', 'instantiate')).toBe('single.ts#Only (import_resolved)');
    expect(resolve('a.ts', 'Unclear')).toBe('- (unresolved)');
    // A default import of an object is used like a module.
    expect(resolve('a.ts', 'Unclear.two')).toBe('several.ts#two (import_resolved)');
  });

  it('follow re-exports: by name, renamed, all, and as a namespace', () => {
    const resolve = lookup([
      file(
        'a.ts',
        [],
        [dependency('import', ['plain', 'renamed', 'starred', 'grouped', 'missing'], 'barrel.ts')],
      ),
      file(
        'barrel.ts',
        [],
        [
          dependency('reexport', ['plain'], 'one.ts'),
          dependency('reexport', ['original as renamed'], 'one.ts'),
          dependency('reexport', ['*'], 'two.ts'),
          dependency('reexport', ['* as grouped'], 'three.ts'),
          dependency('reexport', ['*'], null),
        ],
      ),
      file('one.ts', ['function plain', 'function original']),
      file('two.ts', ['function starred']),
      file('three.ts', ['function inner']),
    ]);

    expect(resolve('a.ts', 'plain')).toBe('one.ts#plain (import_resolved)');
    expect(resolve('a.ts', 'renamed')).toBe('one.ts#original (import_resolved)');
    expect(resolve('a.ts', 'starred')).toBe('two.ts#starred (import_resolved)');
    expect(resolve('a.ts', 'grouped.inner')).toBe('three.ts#inner (import_resolved)');
    expect(resolve('a.ts', 'missing')).toBe('- (unresolved)');
  });

  it('follow a chain of re-exports up to a fixed depth', () => {
    const chain = (length: number) => {
      const files = [file('start.ts', [], [dependency('import', ['deep'], 'hop0.ts')])];
      for (let hop = 0; hop < length; hop += 1) {
        files.push(
          file(
            `hop${String(hop)}.ts`,
            [],
            [dependency('reexport', ['*'], `hop${String(hop + 1)}.ts`)],
          ),
        );
      }
      files.push(file(`hop${String(length)}.ts`, ['function deep']));
      return lookup(files)('start.ts', 'deep');
    };

    expect(chain(MAX_REEXPORT_DEPTH)).toBe(
      `hop${String(MAX_REEXPORT_DEPTH)}.ts#deep (import_resolved)`,
    );
    expect(chain(MAX_REEXPORT_DEPTH + 1)).toBe('- (unresolved)');
  });

  it('do not loop on files that re-export each other', () => {
    const resolve = lookup([
      file('a.ts', [], [dependency('import', ['lost', 'found'], 'x.ts')]),
      file('x.ts', [], [dependency('reexport', ['*'], 'y.ts')]),
      file('y.ts', ['function found'], [dependency('reexport', ['*'], 'x.ts')]),
    ]);

    expect(resolve('a.ts', 'lost')).toBe('- (unresolved)');
    expect(resolve('a.ts', 'found')).toBe('y.ts#found (import_resolved)');
  });

  it('follow a name that the imported file itself imported', () => {
    const resolve = lookup([
      file('main.py', [], [dependency('import', ['User'], 'pkg/__init__.py')]),
      file('pkg/__init__.py', [], [dependency('import', ['User'], 'pkg/models.py')]),
      file('pkg/models.py', ['class User']),
    ]);

    expect(resolve('main.py', 'User')).toBe('pkg/models.py#User (import_resolved)');
  });

  it('prefer a type for a type use and a value for a call when a file has both under one name', () => {
    const files = [
      file('a.ts', [], [dependency('import', ['Shape'], 'b.ts')]),
      {
        path: 'b.ts',
        imports: [],
        symbols: [
          {
            id: 'value',
            name: 'Shape',
            kind: 'variable' as const,
            isExported: true,
            parentId: null,
          },
          {
            id: 'type',
            name: 'Shape',
            kind: 'type_alias' as const,
            isExported: true,
            parentId: null,
          },
        ],
      },
    ];
    const resolve = lookup(files);

    expect(resolve('a.ts', 'Shape', 'type_ref')).toBe('type (import_resolved)');
    expect(resolve('a.ts', 'Shape', 'implements')).toBe('type (import_resolved)');
    expect(resolve('a.ts', 'Shape', 'call')).toBe('value (import_resolved)');
  });
});

describe('Python modules', () => {
  const resolve = lookup([
    file(
      'app/views.py',
      [],
      [
        dependency('import', [], 'app/util/text.py'),
        dependency('import', ['models'], 'app/models.py'),
        dependency('import', ['* as np'], null),
        dependency('import', ['helpers'], 'app/__init__.py'),
      ],
    ),
    file('app/util/text.py', ['function slugify']),
    file('app/models.py', ['class User', 'method User.save']),
    file('app/__init__.py', []),
  ]);

  it('are bound under their full dotted name by a plain import', () => {
    // `dependency()` writes the target as the specifier; the real one is the dotted name.
    const direct = lookup([
      {
        path: 'main.py',
        symbols: [],
        imports: [
          {
            specifier: 'app.util.text',
            kind: 'import',
            importedNames: [],
            targetPath: 'app/util/text.py',
          },
          {
            specifier: 'app.models',
            kind: 'import',
            importedNames: [],
            targetPath: 'app/models.py',
          },
        ],
      },
      file('app/util/text.py', ['function slugify']),
      file('app/models.py', ['class User', 'method User.save']),
    ]);

    expect(direct('main.py', 'app.util.text.slugify')).toBe(
      'app/util/text.py#slugify (import_resolved)',
    );
    expect(direct('main.py', 'app.models.User.save')).toBe(
      'app/models.py#User.save (import_resolved)',
    );
    // `app.other` was not imported.
    expect(direct('main.py', 'app.other.thing')).toBe('- (unresolved)');
  });

  it('are what `from package import module` binds', () => {
    expect(resolve('app/views.py', 'models.User')).toBe('app/models.py#User (import_resolved)');
    expect(resolve('app/views.py', 'models.User.save')).toBe(
      'app/models.py#User.save (import_resolved)',
    );
    // `helpers` is neither a symbol of the package nor a module file with that name.
    expect(resolve('app/views.py', 'helpers.run')).toBe('- (unresolved)');
    expect(resolve('app/views.py', 'np.array')).toBe('- (unresolved)');
  });
});

describe('names the file defines itself', () => {
  const resolve = lookup([
    file('a.ts', [
      'class Service',
      'method Service.run',
      'method Service.stop',
      'class Service.Inner',
      '-function helper',
      'enum Level',
      'function standalone',
    ]),
    file('b.ts', ['function helper', 'class Service']),
  ]);

  it('lead to its own symbol, not to one of the same name elsewhere', () => {
    expect(resolve('a.ts', 'helper')).toBe('a.ts#helper (same_file)');
    expect(resolve('a.ts', 'Service', 'instantiate')).toBe('a.ts#Service (same_file)');
    expect(resolve('a.ts', 'Service.run')).toBe('a.ts#Service.run (same_file)');
    expect(resolve('a.ts', 'Service.nope')).toBe('- (unresolved)');
  });

  it('lead through this and self to a member of the class the use is written in', () => {
    expect(resolve('a.ts', 'this.stop', 'call', 'Service.run')).toBe(
      'a.ts#Service.stop (same_file)',
    );
    expect(resolve('a.ts', 'self.stop', 'call', 'Service.run')).toBe(
      'a.ts#Service.stop (same_file)',
    );
    expect(resolve('a.ts', 'cls.run', 'call', 'Service.stop')).toBe('a.ts#Service.run (same_file)');
    expect(resolve('a.ts', 'this.missing', 'call', 'Service.run')).toBe('- (unresolved)');
    // Outside a class there is nothing `this` could mean.
    expect(resolve('a.ts', 'this.stop', 'call', 'standalone')).toBe('- (unresolved)');
    expect(resolve('a.ts', 'this.stop')).toBe('- (unresolved)');
    expect(resolve('a.ts', 'this.stop.again', 'call', 'Service.run')).toBe('- (unresolved)');
  });
});

describe('names known only by how they are written', () => {
  it('match the one exported symbol of the repository with that name', () => {
    const resolve = lookup([
      file('a.ts', []),
      file('b.ts', ['function unique', '-function hidden', 'class Widget', 'method Widget.draw']),
    ]);

    expect(resolve('a.ts', 'unique')).toBe('b.ts#unique (name_match)');
    expect(resolve('a.ts', 'Widget', 'instantiate')).toBe('b.ts#Widget (name_match)');
    // Not exported, so no other file can mean it.
    expect(resolve('a.ts', 'hidden')).toBe('- (unresolved)');
    // Members are not matched by name: `draw` could be anything's.
    expect(resolve('a.ts', 'draw')).toBe('- (unresolved)');
    expect(resolve('a.ts', 'nothing')).toBe('- (unresolved)');
  });

  it('do not match when two symbols share the name', () => {
    const resolve = lookup([
      file('a.ts', []),
      file('b.ts', ['function twin']),
      file('c.ts', ['function twin']),
    ]);

    expect(resolve('a.ts', 'twin')).toBe('- (unresolved)');
  });

  it('do not match a symbol of a kind the use cannot mean', () => {
    const resolve = lookup([
      file('a.ts', []),
      file('b.ts', ['interface Options', 'type_alias Id', 'function make']),
    ]);

    expect(resolve('a.ts', 'Options', 'call')).toBe('- (unresolved)');
    expect(resolve('a.ts', 'Id', 'instantiate')).toBe('- (unresolved)');
    expect(resolve('a.ts', 'Options', 'implements')).toBe('b.ts#Options (name_match)');
    expect(resolve('a.ts', 'Options', 'extends')).toBe('b.ts#Options (name_match)');
    expect(resolve('a.ts', 'make', 'implements')).toBe('- (unresolved)');
  });

  it('never match a dotted name', () => {
    const resolve = lookup([
      file('a.ts', []),
      file('b.ts', ['class Config', 'method Config.load']),
    ]);

    expect(resolve('a.ts', 'Config.load')).toBe('- (unresolved)');
  });
});

describe('files the resolver knows nothing about', () => {
  it('resolve nothing', () => {
    const resolve = lookup([file('b.ts', ['function helper'])]);

    expect(resolve('unknown.ts', 'helper')).toBe('- (unresolved)');
    expect(resolve('notes.md', 'helper')).toBe('- (unresolved)');
  });
});
