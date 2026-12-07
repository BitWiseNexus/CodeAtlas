import { describe, expect, it } from 'vitest';
import { parseFile } from '../parsing/index.js';
import { bindingsOf, sourceLanguage } from './bindings.js';

async function facts(path: string, source: string) {
  const parsed = await parseFile(path, new TextEncoder().encode(source));
  expect(parsed.parseStatus).toBe('parsed');
  return parsed;
}

/** `kind specifier {names}` for every import of a source. */
async function importsOf(path: string, source: string): Promise<string[]> {
  return (await facts(path, source)).imports.map(
    (draft) =>
      `${draft.kind} ${draft.specifier}${draft.importedNames.length === 0 ? '' : ` {${draft.importedNames.join(', ')}}`}`,
  );
}

/** `kind name` for every use of a name in a source, in the order of their lines. */
async function usesOf(path: string, source: string): Promise<string[]> {
  return (await facts(path, source)).references.map(
    (reference) => `${reference.kind} ${reference.name}`,
  );
}

describe('imports in TypeScript and JavaScript', () => {
  it('reads every form of import statement', async () => {
    const source = [
      "import React from 'react';",
      "import def, { a, b as c } from './one';",
      "import * as ns from './two';",
      "import d, * as rest from './three';",
      "import type { T } from './types';",
      "import { type U, v } from './mixed';",
      "import './side-effect';",
      "import fs = require('node:fs');",
    ].join('\n');

    expect(await importsOf('a.ts', source)).toEqual([
      'import react {default as React}',
      'import ./one {default as def, a, b as c}',
      'import ./two {* as ns}',
      'import ./three {default as d, * as rest}',
      'import ./types {T}',
      'import ./mixed {U, v}',
      'import ./side-effect',
      'require node:fs {* as fs}',
    ]);
  });

  it('reads re-exports, and leaves exports of the file itself alone', async () => {
    const source = [
      "export { a, b as c } from './one';",
      "export * from './two';",
      "export * as group from './three';",
      "export { default } from './four';",
      "export type { T } from './types';",
      'export const own = 1;',
      'export { own as renamed };',
    ].join('\n');

    expect(await importsOf('a.ts', source)).toEqual([
      'reexport ./one {a, b as c}',
      'reexport ./two {*}',
      'reexport ./three {* as group}',
      'reexport ./four {default}',
      'reexport ./types {T}',
    ]);
  });

  it('reads require and dynamic import with a literal argument', async () => {
    const source = [
      "const whole = require('./whole');",
      "const { part, other: renamed } = require('./parts');",
      "require('./side-effect');",
      "const value = require('./deep').value;",
      "const lazy = await import('./lazy');",
      "import('./fire-and-forget');",
    ].join('\n');

    expect(await importsOf('a.js', source)).toEqual([
      'require ./whole {* as whole}',
      'require ./parts {part, other as renamed}',
      'require ./side-effect',
      'require ./deep',
      'dynamic_import ./lazy',
      'dynamic_import ./fire-and-forget',
    ]);
  });

  it('ignores a module name that is not a plain string', async () => {
    const source = [
      'const name = "x";',
      'require(name);',
      'require(`./${name}`);',
      'import(`./pages/${name}`);',
      "require('./a' + name);",
      "require('./two', 'arguments');",
    ].join('\n');

    expect(await importsOf('a.js', source)).toEqual([]);
  });

  it('records the line each import starts on', async () => {
    const parsed = await facts('a.ts', "\n\nimport {\n  a,\n  b,\n} from './x';\nimport './y';\n");

    expect(parsed.imports.map((draft) => draft.line)).toEqual([3, 7]);
  });
});

describe('imports in Python', () => {
  it('reads plain imports, one per module', async () => {
    expect(await importsOf('a.py', 'import os\nimport a.b.c, d as e\nimport x.y as z\n')).toEqual([
      'import os',
      'import a.b.c',
      'import d {* as e}',
      'import x.y {* as z}',
    ]);
  });

  it('reads from-imports, one per name, relative ones included', async () => {
    const source = [
      'from pkg.mod import one, two as second',
      'from . import sibling',
      'from .models import User',
      'from ..shared.util import (',
      '    helper,',
      '    other as renamed,',
      ')',
      'from stars import *',
    ].join('\n');

    expect(await importsOf('a.py', source)).toEqual([
      'import pkg.mod {one}',
      'import pkg.mod {two as second}',
      'import . {sibling}',
      'import .models {User}',
      'import ..shared.util {helper}',
      'import ..shared.util {other as renamed}',
      'import stars {*}',
    ]);
  });

  it('reads imports inside functions and conditions, and skips __future__', async () => {
    const source = [
      'from __future__ import annotations',
      'try:',
      '    import fast',
      'except ImportError:',
      '    import slow as fast',
      'def load():',
      '    from .late import thing',
    ].join('\n');

    expect(await importsOf('a.py', source)).toEqual([
      'import fast',
      'import slow {* as fast}',
      'import .late {thing}',
    ]);
  });
});

describe('what an import binds', () => {
  it('lists local names with what they stand for', () => {
    expect(
      bindingsOf(
        {
          specifier: './x',
          kind: 'import',
          importedNames: ['default as D', 'a', 'b as c', '* as ns'],
        },
        'script',
      ),
    ).toEqual([
      { local: 'D', imported: 'default' },
      { local: 'a', imported: 'a' },
      { local: 'c', imported: 'b' },
      { local: 'ns', imported: '*' },
    ]);
  });

  it('binds nothing for re-exports, dynamic imports, side-effect imports and import *', () => {
    expect(
      bindingsOf({ specifier: './x', kind: 'reexport', importedNames: ['a'] }, 'script'),
    ).toEqual([]);
    expect(
      bindingsOf({ specifier: './x', kind: 'dynamic_import', importedNames: [] }, 'script'),
    ).toEqual([]);
    expect(bindingsOf({ specifier: './x', kind: 'import', importedNames: [] }, 'script')).toEqual(
      [],
    );
    expect(bindingsOf({ specifier: 'm', kind: 'import', importedNames: ['*'] }, 'python')).toEqual(
      [],
    );
  });

  it("binds a plain Python import under the module's dotted name", () => {
    expect(bindingsOf({ specifier: 'a.b.c', kind: 'import', importedNames: [] }, 'python')).toEqual(
      [{ local: 'a.b.c', imported: '*' }],
    );
  });

  it('knows which rules a file follows', () => {
    expect(sourceLanguage('src/a.ts')).toBe('script');
    expect(sourceLanguage('src/a.TSX')).toBe('script');
    expect(sourceLanguage('legacy/x.cjs')).toBe('script');
    expect(sourceLanguage('pkg/mod.py')).toBe('python');
    expect(sourceLanguage('pkg/stub.pyi')).toBe('python');
    expect(sourceLanguage('README.md')).toBeNull();
    expect(sourceLanguage('Makefile')).toBeNull();
    expect(sourceLanguage('.ts')).toBeNull();
  });
});

describe('uses of names', () => {
  it('records calls, constructions and base classes', async () => {
    const source = [
      "import { Base, make, Tool } from './lib';",
      'export class Service extends Base {',
      '  run() { return make(new Tool()); }',
      '}',
    ].join('\n');

    expect(await usesOf('a.ts', source)).toEqual(['extends Base', 'instantiate Tool', 'call make']);
  });

  it('tells implementing and extending a type from mentioning it', async () => {
    const source = [
      "import type { Readable, Options, Listener, Extra } from './types';",
      'export class Stream implements Readable, Listener<string> {',
      '  open(options: Options): Extra[] { return []; }',
      '}',
      'export interface Wide extends Readable, Listener<number> {}',
    ].join('\n');

    expect(await usesOf('a.ts', source)).toEqual([
      'implements Listener',
      'implements Readable',
      'type_ref Extra',
      'type_ref Options',
      'extends Listener',
      'extends Readable',
    ]);
  });

  it('keeps only type names that are imported or declared in the file', async () => {
    const source = [
      "import type { Known } from './types';",
      'interface Own { value: string }',
      'export function f<T>(a: Known, b: Own, c: Promise<T>, d: Record<string, T>): Array<Own> {',
      '  return [];',
      '}',
    ].join('\n');

    expect(await usesOf('a.ts', source)).toEqual(['type_ref Known', 'type_ref Own']);
  });

  it('does not take the name of a declaration for a use of it', async () => {
    const source = [
      'export class Thing {}',
      'export interface Shape {}',
      'export type Id = string;',
      'export enum Level { Low }',
    ].join('\n');

    expect(await usesOf('a.ts', source)).toEqual([]);
  });

  it('leaves out parameters, local variables and what is declared inside the function', async () => {
    const source = [
      "import { imported } from './lib';",
      'export function outer(callback: () => void, { option }: Options, ...rest: Fn[]) {',
      '  callback();',
      '  option();',
      '  const local = () => 1;',
      '  local();',
      '  function nested() {}',
      '  nested();',
      '  const [first, { deep }] = rest;',
      '  first();',
      '  deep();',
      '  try { imported(); } catch (error) { error(); }',
      '  for (const item of rest) { item(); }',
      '  [1].map((entry) => entry());',
      '}',
    ].join('\n');

    expect(await usesOf('a.ts', source)).toEqual(['call imported']);
  });

  it('keeps a name that is local to another function', async () => {
    const source = [
      "import { shared } from './lib';",
      'function one(shared: () => void) { shared(); }',
      'function two() { shared(); }',
    ].join('\n');
    const parsed = await facts('a.ts', source);

    expect(parsed.references).toEqual([{ symbol: 1, name: 'shared', kind: 'call', line: 3 }]);
  });

  it('leaves out calls on values of unknown type and on plain variables of the file', async () => {
    const source = [
      "import { create } from './lib';",
      'const router = create();',
      'const logger = console;',
      'router.get("/");',
      'logger.info("x");',
      'console.log("y");',
      'JSON.parse("{}");',
      'router();',
      'export function f(input: string) { return input.trim(); }',
    ].join('\n');

    expect(await usesOf('a.ts', source)).toEqual(['call create']);
  });

  it('keeps dotted names that start at an import, a class, a namespace or an enum of the file', async () => {
    const source = [
      "import * as lib from './lib';",
      "import { Tool } from './tool';",
      'class Own { static make() {} }',
      'namespace Space { export function run() {} }',
      'lib.run();',
      'lib.deep.er.call();',
      'Tool.create();',
      'Own.make();',
      'Space.run();',
    ].join('\n');

    expect(await usesOf('a.ts', source)).toEqual([
      'call lib.run',
      'call lib.deep.er.call',
      'call Tool.create',
      'call Own.make',
      'call Space.run',
    ]);
  });

  it('keeps this.method and drops what goes through a property', async () => {
    const source = [
      'export class Service {',
      '  run() {',
      '    this.helper();',
      '    this.repo.find();',
      '    this?.optional();',
      '    super.run();',
      '  }',
      '  helper() {}',
      '  optional() {}',
      '}',
    ].join('\n');

    expect(await usesOf('a.ts', source)).toEqual(['call this.helper', 'call this.optional']);
  });

  it('records each name once per symbol and kind, at its first line', async () => {
    const source = [
      "import { log, Tool } from './lib';",
      'export function one() {',
      '  log(1);',
      '  log(2);',
      '  new Tool();',
      '  Tool();',
      '}',
      'export function two() { log(3); }',
      'log(4);',
    ].join('\n');
    const parsed = await facts('a.ts', source);

    expect(parsed.references).toEqual([
      { symbol: 0, name: 'log', kind: 'call', line: 3 },
      { symbol: 0, name: 'Tool', kind: 'instantiate', line: 5 },
      { symbol: 0, name: 'Tool', kind: 'call', line: 6 },
      { symbol: 1, name: 'log', kind: 'call', line: 8 },
      { symbol: null, name: 'log', kind: 'call', line: 9 },
    ]);
  });

  it('attributes a use to the innermost symbol around it', async () => {
    const source = [
      "import { a, b, c } from './lib';",
      'export class Outer {',
      '  method() { a(); }',
      '  static Inner = class { run() { b(); } };',
      '}',
      'export const value = c();',
    ].join('\n');
    const parsed = await facts('a.ts', source);
    const where = parsed.references.map(
      (reference) =>
        `${reference.name} in ${reference.symbol === null ? '-' : (parsed.symbols[reference.symbol]?.qualifiedName ?? '?')}`,
    );

    expect(where).toEqual(['a in Outer.method', 'b in Outer', 'c in value']);
  });

  it('treats a rendered component as called, and HTML elements as nothing', async () => {
    const source = [
      "import { Card, icons } from './ui';",
      'export function Page() {',
      '  return (',
      '    <main>',
      '      <Card title="x">text</Card>',
      '      <icons.Star />',
      '      <section />',
      '    </main>',
      '  );',
      '}',
    ].join('\n');

    expect(await usesOf('a.tsx', source)).toEqual(['call Card', 'call icons.Star']);
    expect(await usesOf('a.jsx', source)).toEqual(['call Card', 'call icons.Star']);
  });

  it('reads JavaScript classes and CommonJS bindings', async () => {
    const source = [
      "const base = require('./base');",
      "const { helper } = require('./helper');",
      'class Child extends base.Parent {',
      '  run(options = {}) { helper(); options(); }',
      '}',
      'module.exports = { Child };',
    ].join('\n');

    expect(await usesOf('a.js', source)).toEqual(['extends base.Parent', 'call helper']);
  });

  it('reads Python calls, base classes and self', async () => {
    const source = [
      'import os',
      'from .base import Base, mixins',
      'from .tools import build',
      '',
      'class Service(Base, mixins.Loud, metaclass=Meta):',
      '    def run(self, callback, *args, **kwargs):',
      '        self.prepare()',
      '        self.client.send()',
      '        callback()',
      '        args()',
      '        result = build()',
      '        result()',
      '        os.path.join("a")',
      '        print(result)',
      '        for item in result:',
      '            item()',
      '        with open("f") as handle:',
      '            handle()',
      '        return [entry() for entry in result]',
      '',
      '    def prepare(self):',
      '        pass',
    ].join('\n');

    expect(await usesOf('a.py', source)).toEqual([
      'extends Base',
      'extends mixins.Loud',
      'call self.prepare',
      'call build',
      'call os.path.join',
      'call print',
      'call open',
    ]);
  });

  it('finds nothing in a file without code that uses names', async () => {
    const parsed = await facts('a.ts', 'export const answer = 42;\n');

    expect(parsed.imports).toEqual([]);
    expect(parsed.references).toEqual([]);
  });

  it('returns no imports or uses for files without a grammar', async () => {
    const parsed = await parseFile('notes.md', new TextEncoder().encode("import x from './y'\n"));

    expect(parsed.parseStatus).toBe('fallback');
    expect(parsed.imports).toEqual([]);
    expect(parsed.references).toEqual([]);
  });

  it('still reads what it can from a file with syntax errors', async () => {
    const source =
      "import { ok } from './lib';\nexport function f() { ok(); }\nfunction broken( {\n";
    const parsed = await facts('a.ts', source);

    expect(parsed.imports.map((draft) => draft.specifier)).toEqual(['./lib']);
    expect(parsed.references.map((reference) => reference.name)).toContain('ok');
  });
});
