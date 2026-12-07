import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { MAX_CHUNK_CHARACTERS } from './chunker.js';
import { parseFile, type ParsedFile } from './index.js';
import { grammarForPath } from './loader.js';

// Fixture sources carry a `.txt` suffix so that the linter, the formatter and the
// compiler leave them alone; the parser is given the name without it.
const FIXTURES = new URL('../../../test/fixtures/parsing/', import.meta.url);

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

async function parseFixture(name: string): Promise<{ parsed: ParsedFile; source: string }> {
  const content = await readFile(new URL(`${name}.txt`, FIXTURES));
  return {
    parsed: await parseFile(`src/${name}`, content),
    source: content.toString('utf8').replace(/\r\n/g, '\n'),
  };
}

/** A readable account of what was found, kept next to the fixture as its golden file. */
function describeParsed(parsed: ParsedFile): string {
  const symbols = parsed.symbols.map((symbol) => {
    const flags = symbol.isExported ? 'exported' : 'internal';
    const doc = symbol.docstring === null ? '' : `\n      doc: ${JSON.stringify(symbol.docstring)}`;
    return (
      `  ${symbol.kind} ${symbol.qualifiedName} [${String(symbol.startLine)}-${String(symbol.endLine)}] ${flags}` +
      `\n      signature: ${symbol.signature ?? '(none)'}${doc}`
    );
  });
  const chunks = parsed.chunks.map((chunk) => {
    const owner =
      chunk.symbol === null ? '' : ` ${parsed.symbols[chunk.symbol]?.qualifiedName ?? '?'}`;
    const header = chunk.contextHeader
      .split('\n')
      .slice(1)
      .map((line) => `\n      ${line}`)
      .join('');
    return `  ${chunk.chunkType} [${String(chunk.startLine)}-${String(chunk.endLine)}]${owner}${header}`;
  });
  return [
    `status: ${parsed.parseStatus}`,
    `lines: ${String(parsed.lineCount)}`,
    'symbols:',
    ...symbols,
    'chunks:',
    ...chunks,
    '',
  ].join('\n');
}

/** Every line belongs to exactly one chunk, and each chunk is exactly its lines. */
function expectExactCover(parsed: ParsedFile, source: string): void {
  const lines = source.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  expect(parsed.lineCount).toBe(lines.length);
  let next = 1;
  for (const chunk of parsed.chunks) {
    expect(chunk.startLine).toBe(next);
    expect(chunk.endLine).toBeGreaterThanOrEqual(chunk.startLine);
    expect(chunk.content).toBe(lines.slice(chunk.startLine - 1, chunk.endLine).join('\n'));
    next = chunk.endLine + 1;
  }
  expect(next).toBe(lines.length + 1);
}

function symbolNames(parsed: ParsedFile): string[] {
  return parsed.symbols.map((symbol) => `${symbol.kind} ${symbol.qualifiedName}`);
}

describe('grammarForPath', () => {
  it('picks the grammar by extension, whatever its case', () => {
    expect(grammarForPath('src/a.ts')).toBe('typescript');
    expect(grammarForPath('src/a.mts')).toBe('typescript');
    expect(grammarForPath('src/App.TSX')).toBe('tsx');
    expect(grammarForPath('lib/a.jsx')).toBe('javascript');
    expect(grammarForPath('lib/a.cjs')).toBe('javascript');
    expect(grammarForPath('tool/run.py')).toBe('python');
    expect(grammarForPath('stubs/run.pyi')).toBe('python');
  });

  it('has no grammar for other languages, for files without an extension and for dotfiles', () => {
    expect(grammarForPath('main.go')).toBeNull();
    expect(grammarForPath('README.md')).toBeNull();
    expect(grammarForPath('Makefile')).toBeNull();
    expect(grammarForPath('.ts')).toBeNull();
    expect(grammarForPath('dir.ts/readme')).toBeNull();
  });
});

describe('golden files', () => {
  it.each(['service.ts', 'component.tsx', 'legacy.js', 'models.py', 'broken.ts'])(
    '%s yields the recorded symbols and chunk boundaries',
    async (name) => {
      const { parsed, source } = await parseFixture(name);

      expect(parsed.parseStatus).toBe('parsed');
      expectExactCover(parsed, source);
      await expect(describeParsed(parsed)).toMatchFileSnapshot(
        `../../../test/fixtures/parsing/${name}.golden.txt`,
      );
    },
  );
});

describe('TypeScript', () => {
  it('finds classes, members, functions, types and exported constants, and no locals', async () => {
    const { parsed } = await parseFixture('service.ts');

    expect(symbolNames(parsed)).toEqual([
      'variable MAX_ATTEMPTS',
      'interface Task',
      'type_alias TaskFilter',
      'enum Priority',
      'class TaskService',
      'method TaskService.constructor',
      'method TaskService.create',
      'method TaskService.forget',
      'method TaskService.#audit',
      'function byTitle',
      'function delay',
      'function retry',
      'module Internal',
      'function Internal.reset',
      'function Internal.hidden',
      'function helper',
    ]);
  });

  it('knows what a file exports, including through an export list', async () => {
    const { parsed } = await parseFixture('service.ts');
    const exported = (name: string) =>
      parsed.symbols.find((symbol) => symbol.qualifiedName === name)?.isExported;

    expect(exported('TaskService')).toBe(true);
    expect(exported('TaskService.create')).toBe(true);
    expect(exported('TaskService.forget')).toBe(false); // private
    expect(exported('TaskService.#audit')).toBe(false);
    expect(exported('delay')).toBe(false);
    expect(exported('retry')).toBe(true);
    expect(exported('helper')).toBe(true); // export { helper }
    expect(exported('Internal')).toBe(true);
    expect(exported('Internal.reset')).toBe(true);
    expect(exported('Internal.hidden')).toBe(false);
  });

  it('records signatures without bodies, doc comments without markers, and parents', async () => {
    const { parsed } = await parseFixture('service.ts');
    const find = (name: string) => parsed.symbols.find((symbol) => symbol.qualifiedName === name);

    expect(find('TaskService')).toMatchObject({
      signature: 'class TaskService',
      docstring: 'Looks after tasks.\nSecond line of the description.',
      parent: null,
    });
    const create = find('TaskService.create');
    expect(create).toMatchObject({
      signature: 'async create(title: string): Promise<Task>',
      docstring: 'Creates a task and remembers it.',
    });
    expect(parsed.symbols[create?.parent ?? -1]?.name).toBe('TaskService');
    expect(find('byTitle')).toMatchObject({
      signature: 'const byTitle = (title: string): TaskFilter =>',
      docstring: 'Plain line comment above a function.\nIt has two lines.',
    });
    expect(find('MAX_ATTEMPTS')?.signature).toBe('const MAX_ATTEMPTS = 3');
  });

  it('describes each chunk in its header: file, symbol, signature and what it uses', async () => {
    const { parsed } = await parseFixture('service.ts');
    const chunk = parsed.chunks.find((entry) => entry.chunkType === 'class');

    expect(chunk?.contextHeader).toBe(
      [
        '// File: src/service.ts',
        '// Symbol: TaskService (exported class)',
        '// Signature: class TaskService',
        '// Uses: Injectable, Map, randomUUID, cache.set, store.save, cache.delete, Logger, store',
      ].join('\n'),
    );
    expect(chunk?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chunk?.tokenEstimate).toBe(Math.ceil((chunk?.content.length ?? 0) / 4));
  });

  it('parses TSX with its own grammar', async () => {
    const { parsed } = await parseFixture('component.tsx');

    expect(symbolNames(parsed)).toEqual([
      'interface CounterProps',
      'function Counter',
      'function Hidden',
    ]);
    expect(parsed.chunks.find((chunk) => chunk.chunkType === 'function')?.contextHeader).toContain(
      '// Uses: useState, setCount, Button',
    );
  });
});

describe('JavaScript', () => {
  it('finds CommonJS exports as well as classes and functions', async () => {
    const { parsed } = await parseFixture('legacy.js');
    const summary = parsed.symbols.map(
      (symbol) => `${symbol.kind} ${symbol.qualifiedName} ${symbol.isExported ? '+' : '-'}`,
    );

    expect(summary).toEqual([
      'function readJson +',
      'class Cache +',
      'method Cache.get +',
      'method Cache.onChange +',
      'function writeJson +',
      'function unused -',
      'function clear +',
    ]);
  });
});

describe('Python', () => {
  it('finds classes, methods, nested classes, functions and module-level names', async () => {
    const { parsed } = await parseFixture('models.py');
    const summary = parsed.symbols.map(
      (symbol) => `${symbol.kind} ${symbol.qualifiedName} ${symbol.isExported ? '+' : '-'}`,
    );

    expect(summary).toEqual([
      'variable DEFAULT_LIMIT +',
      'variable _registry -',
      'class OutOfStock +',
      'class Item +',
      'method Item.take +',
      'method Item.empty +',
      'method Item._reset -',
      'class Item.Meta +',
      'method Item.Meta.describe +',
      'function load +',
      'function _private_helper -',
    ]);
  });

  it('reads docstrings, and falls back to the comment above', async () => {
    const { parsed } = await parseFixture('models.py');
    const find = (name: string) => parsed.symbols.find((symbol) => symbol.qualifiedName === name);

    expect(find('Item')?.docstring).toBe(
      'One thing on a shelf.\n\nHolds its name and how many are left.',
    );
    expect(find('Item.take')).toMatchObject({
      signature: 'def take(self, amount: int = 1) -> int',
      docstring: 'Removes some of the item.',
    });
    expect(find('OutOfStock')?.docstring).toBe('Raised when stock runs out.');
    expect(find('load')?.signature).toBe(
      'async def load(path: str, limit: Maybe[int] = None) -> list',
    );
  });

  it('keeps decorators with what they decorate', async () => {
    const { parsed, source } = await parseFixture('models.py');
    const item = parsed.symbols.find((symbol) => symbol.name === 'Item');
    const lines = source.split('\n');

    expect(lines[(item?.startLine ?? 0) - 1]).toBe('@dataclass');
  });
});

describe('a file with syntax errors', () => {
  it('is still indexed, with the symbols the parser could recover', async () => {
    const { parsed, source } = await parseFixture('broken.ts');

    expect(parsed.parseStatus).toBe('parsed');
    expect(parsed.parserFailed).toBe(false);
    expect(parsed.symbols.map((symbol) => symbol.name)).toContain('before');
    expect(parsed.chunks.length).toBeGreaterThan(0);
    expectExactCover(parsed, source);
  });

  it('is indexed even when it is nothing but noise', async () => {
    const source = '}}}} ((( <<< class function = = =\n@@@\n';
    const parsed = await parseFile('src/noise.ts', bytes(source));

    expect(parsed.parseStatus).toBe('parsed');
    expectExactCover(parsed, source);
  });
});

describe('large classes', () => {
  function largeClass(): string {
    const methods = Array.from({ length: 12 }, (_unused, number) =>
      [
        `  /** Does thing ${String(number)}. */`,
        `  async step${String(number)}(input: string): Promise<string> {`,
        `    const prepared = input.trim().toLowerCase() + '${'x'.repeat(40)}';`,
        `    this.calls += 1;`,
        `    return prepared + String(this.calls) + '${'y'.repeat(40)}';`,
        '  }',
        '',
      ].join('\n'),
    );
    return [
      "import { Base } from './base';",
      '',
      '/** A class with a lot in it. */',
      'export class Pipeline extends Base {',
      '  private calls = 0;',
      "  readonly name = 'pipeline';",
      '',
      ...methods.slice(0, 6),
      '  private between = true;',
      '',
      ...methods.slice(6),
      '}',
      '',
      'export const pipeline = new Pipeline();',
      '',
    ].join('\n');
  }

  it('are split into a header and one chunk per method', async () => {
    const source = largeClass();
    const parsed = await parseFile('src/pipeline.ts', bytes(source));
    const types = parsed.chunks.map((chunk) => chunk.chunkType);

    expect(types.filter((type) => type === 'class')).toEqual([]);
    expect(types.filter((type) => type === 'class_header')).toHaveLength(1);
    expect(types.filter((type) => type === 'method')).toHaveLength(12);
    expectExactCover(parsed, source);

    // Each method chunk is that method, with its doc comment, and belongs to its symbol.
    const third = parsed.chunks.filter((chunk) => chunk.chunkType === 'method')[2];
    expect(third?.content.startsWith('  /** Does thing 2. */\n  async step2(')).toBe(true);
    expect(parsed.symbols[third?.symbol ?? -1]?.qualifiedName).toBe('Pipeline.step2');
    expect(third?.contextHeader).toContain('// Symbol: Pipeline.step2 (exported method)');
  });

  it('give the header the declaration, the leading fields and a list of the methods', async () => {
    const parsed = await parseFile('src/pipeline.ts', bytes(largeClass()));
    const header = parsed.chunks.find((chunk) => chunk.chunkType === 'class_header');

    expect(header?.content).toBe(
      [
        '/** A class with a lot in it. */',
        'export class Pipeline extends Base {',
        '  private calls = 0;',
        "  readonly name = 'pipeline';",
        '',
      ].join('\n'),
    );
    expect(parsed.symbols[header?.symbol ?? -1]?.name).toBe('Pipeline');
    expect(header?.contextHeader).toContain(
      '// Members: async step0(input: string): Promise<string>; async step1(input: string)',
    );
  });

  it('keep fields that sit between methods, as a block of the class', async () => {
    const parsed = await parseFile('src/pipeline.ts', bytes(largeClass()));
    const block = parsed.chunks.find((chunk) => chunk.chunkType === 'block');

    expect(block?.content).toContain('private between = true;');
    expect(parsed.symbols[block?.symbol ?? -1]?.name).toBe('Pipeline');
  });

  it('stay one chunk while they are small', async () => {
    const parsed = await parseFile(
      'src/small.ts',
      bytes('export class Small {\n  a = 1;\n  one() {\n    return this.a;\n  }\n}\n'),
    );

    expect(parsed.chunks.map((chunk) => chunk.chunkType)).toEqual(['class']);
  });

  it('are split the same way in Python', async () => {
    const methods = Array.from({ length: 12 }, (_unused, number) =>
      [
        `    def step_${String(number)}(self, value):`,
        `        """Does thing ${String(number)}."""`,
        `        prepared = value.strip().lower() + "${'x'.repeat(60)}"`,
        `        return prepared + "${'y'.repeat(60)}"`,
        '',
      ].join('\n'),
    );
    const source = [
      'class Pipeline(Base):',
      '    """Has a lot in it."""',
      '',
      '    calls = 0',
      '',
      ...methods,
    ].join('\n');
    const parsed = await parseFile('pipeline.py', bytes(source));
    const types = parsed.chunks.map((chunk) => chunk.chunkType);

    expect(types[0]).toBe('class_header');
    expect(types.filter((type) => type === 'method')).toHaveLength(12);
    expect(parsed.chunks[0]?.content).toContain('calls = 0');
    expectExactCover(parsed, source);
  });
});

describe('oversized functions', () => {
  function hugeFunction(statements: number): string {
    const body = Array.from(
      { length: statements },
      (_unused, number) =>
        `  const value${String(number)} = compute(${String(number)}, '${'z'.repeat(60)}');\n  // after ${String(number)}`,
    );
    return ['export function huge(): void {', ...body, '}', ''].join('\n');
  }

  it('are split between statements, never inside one', async () => {
    const source = hugeFunction(120);
    const parsed = await parseFile('src/huge.ts', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(2);
    expect(parsed.chunks.every((chunk) => chunk.chunkType === 'block')).toBe(true);
    expect(parsed.chunks.every((chunk) => chunk.tokenEstimate <= 900)).toBe(true);
    expectExactCover(parsed, source);

    // Every part ends at the end of a statement and starts with what precedes the next.
    for (const chunk of parsed.chunks.slice(0, -1)) {
      expect(chunk.content.endsWith(');')).toBe(true);
    }
    for (const chunk of parsed.chunks.slice(1)) {
      expect(chunk.content.startsWith('  // after ')).toBe(true);
    }
  });

  it('repeat the signature in the header of every part', async () => {
    const parsed = await parseFile('src/huge.ts', bytes(hugeFunction(120)));

    for (const chunk of parsed.chunks) {
      expect(parsed.symbols[chunk.symbol ?? -1]?.name).toBe('huge');
      expect(chunk.contextHeader).toContain('// Signature: function huge(): void');
    }
  });

  it('stay whole below the limit, and when there is no place to cut', async () => {
    const small = await parseFile('src/small.ts', bytes(hugeFunction(20)));
    expect(small.chunks.map((chunk) => chunk.chunkType)).toEqual(['function']);

    const text = `export const text = () =>\n  \`${'one long line of prose inside a template string, again\n'.repeat(200)}\`;\n`;
    const parsed = await parseFile('src/text.ts', bytes(text));
    expect(parsed.chunks.map((chunk) => chunk.chunkType)).toEqual(['function']);
  });

  it('are cut between the members of a literal when that is the whole body', async () => {
    const source = `export const table = () => ({\n${"  key: 'value value value value value value value value',\n".repeat(200)}});\n`;
    const parsed = await parseFile('src/table.ts', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(2);
    expect(parsed.chunks.every((chunk) => chunk.chunkType === 'block')).toBe(true);
    expect(parsed.chunks.every((chunk) => chunk.tokenEstimate <= 900)).toBe(true);
    expect(
      parsed.chunks.every((chunk) => parsed.symbols[chunk.symbol ?? -1]?.name === 'table'),
    ).toBe(true);
    expectExactCover(parsed, source);
  });

  it('are cut between the methods of the object a factory returns', async () => {
    const method = (name: string) =>
      `    async ${name}(input: string) {\n${"      await step(input, 'some argument that makes the line long enough');\n".repeat(30)}    },\n`;
    const source = [
      'export function createService(deps: Deps): Service {',
      '  const { db } = deps;',
      '',
      '  return {',
      method('first') + method('second') + method('third') + method('fourth') + '  };',
      '}',
      '',
    ].join('\n');
    const parsed = await parseFile('src/factory.ts', bytes(source));

    expect(parsed.chunks.map((chunk) => chunk.chunkType)).toEqual([
      'block',
      'block',
      'block',
      'block',
    ]);
    expect(parsed.chunks.map((chunk) => chunk.content.trimStart().split('(')[0])).toEqual([
      'export function createService',
      'async second',
      'async third',
      'async fourth',
    ]);
    for (const chunk of parsed.chunks) {
      expect(chunk.contextHeader).toContain(
        '// Signature: function createService(deps: Deps): Service',
      );
    }
    expectExactCover(parsed, source);
  });

  it('never produce a chunk beyond the size limit, whatever the code looks like', async () => {
    const source = `export const data = [\n${"  'some entry that is long enough to add up quickly, again and again',\n".repeat(900)}];\n`;
    const parsed = await parseFile('src/data.ts', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(1);
    expect(parsed.chunks.every((chunk) => chunk.content.length <= MAX_CHUNK_CHARACTERS)).toBe(true);
    expectExactCover(parsed, source);
  });
});

describe('oversized statements', () => {
  const testCase = (name: string) =>
    `  it('${name}', async () => {\n${"    expect(await compute('some input that makes the line long')).toBe(true);\n".repeat(12)}  });\n`;

  it('cuts a large test suite between its tests', async () => {
    const cases = Array.from({ length: 30 }, (_unused, number) =>
      testCase(`case ${String(number)}`),
    );
    const source = `import { compute } from './compute';\n\ndescribe('compute', () => {\n${cases.join('\n')}});\n`;
    const parsed = await parseFile('src/compute.test.ts', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(3);
    expect(parsed.chunks.every((chunk) => chunk.chunkType === 'module_preamble')).toBe(true);
    expect(parsed.chunks.every((chunk) => chunk.tokenEstimate <= 900)).toBe(true);
    expect(parsed.chunks.every((chunk) => chunk.symbol === null)).toBe(true);
    // The import leads the first part instead of being a chunk of one line.
    expect(parsed.chunks[0]?.content.startsWith("import { compute } from './compute';")).toBe(true);
    expect(parsed.chunks[0]?.content).toContain("it('case 0'");
    // Every part but the last ends where a test ends; none begins in the middle of one.
    for (const chunk of parsed.chunks.slice(1, -1)) {
      expect(chunk.content.trimEnd().endsWith('  });')).toBe(true);
      expect(chunk.content.trimStart().startsWith("it('case ")).toBe(true);
    }
    expect(parsed.chunks[parsed.chunks.length - 1]?.content.endsWith('});')).toBe(true);
    expectExactCover(parsed, source);
  });

  it('looks inside a nested suite that is itself too large', async () => {
    const suite = (name: string) =>
      `  describe('${name}', () => {\n${Array.from({ length: 20 }, (_unused, number) => testCase(`${name} ${String(number)}`)).join('')}  });\n`;
    const source = `describe('outer', () => {\n${suite('alpha')}\n${suite('beta')}});\n`;
    const parsed = await parseFile('src/nested.test.ts', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(4);
    expect(parsed.chunks.every((chunk) => chunk.tokenEstimate <= 900)).toBe(true);
    expectExactCover(parsed, source);
  });

  it('cuts a large constant between its entries, keeping every part with its symbol', async () => {
    const source = `export const ROUTES = {\n${Array.from({ length: 150 }, (_unused, number) => `  route${String(number)}: { path: '/some/path/${String(number)}', handler: 'handler' },\n`).join('')}};\n`;
    const parsed = await parseFile('src/routes.ts', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(2);
    expect(parsed.chunks.every((chunk) => chunk.chunkType === 'block')).toBe(true);
    expect(
      parsed.chunks.every((chunk) => parsed.symbols[chunk.symbol ?? -1]?.name === 'ROUTES'),
    ).toBe(true);
    expect(parsed.chunks.every((chunk) => chunk.tokenEstimate <= 900)).toBe(true);
    expectExactCover(parsed, source);
  });

  it('cuts a large block of a Python script between its statements', async () => {
    const source = `import sys\n\nif __name__ == "__main__":\n${"    run_step(sys.argv, 'an argument long enough to make the line count for something')\n".repeat(120)}`;
    const parsed = await parseFile('tools/script.py', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(2);
    expect(parsed.chunks.every((chunk) => chunk.chunkType === 'module_preamble')).toBe(true);
    expect(parsed.chunks.every((chunk) => chunk.tokenEstimate <= 900)).toBe(true);
    expectExactCover(parsed, source);
  });

  it('leaves a statement of ordinary size alone', async () => {
    const source = `describe('small', () => {\n${testCase('one')}${testCase('two')}});\n`;
    const parsed = await parseFile('src/small.test.ts', bytes(source));

    expect(parsed.chunks.map((chunk) => chunk.chunkType)).toEqual(['module_preamble']);
  });
});

describe('between the definitions', () => {
  it('gathers imports and loose statements into preamble chunks', async () => {
    const { parsed } = await parseFixture('legacy.js');

    expect(parsed.chunks[0]).toMatchObject({ chunkType: 'module_preamble', startLine: 1 });
    expect(parsed.chunks[0]?.content).toContain("const fs = require('fs');");
    expect(parsed.chunks[parsed.chunks.length - 1]?.content).toContain('module.exports =');
  });

  it('merges small neighbouring declarations and gives a large one a chunk of its own', async () => {
    const big = `export interface Big {\n${'  someFieldWithALongName: string | number | undefined;\n'.repeat(20)}}\n`;
    const source = `export type A = string;\nexport type B = number;\n${big}export type C = boolean;\n`;
    const parsed = await parseFile('src/types.ts', bytes(source));

    expect(parsed.chunks.map((chunk) => chunk.chunkType)).toEqual(['block', 'block', 'block']);
    expect(parsed.chunks[0]?.symbol).toBeNull(); // two type aliases share it
    expect(parsed.symbols[parsed.chunks[1]?.symbol ?? -1]?.name).toBe('Big');
    expect(parsed.symbols[parsed.chunks[2]?.symbol ?? -1]?.name).toBe('C');
  });

  it('leaves a comment that trails a statement with that statement', async () => {
    const source = 'setup(); // once\n/** Doc. */\nexport function run() {}\n';
    const parsed = await parseFile('src/run.ts', bytes(source));

    expect(parsed.chunks.map((chunk) => [chunk.chunkType, chunk.startLine, chunk.endLine])).toEqual(
      [
        ['module_preamble', 1, 1],
        ['function', 2, 3],
      ],
    );
    expect(parsed.symbols[0]?.docstring).toBe('Doc.');
  });
});

describe('files without content worth a parser', () => {
  it('yields nothing for an empty file', async () => {
    const parsed = await parseFile('src/empty.ts', new Uint8Array());

    expect(parsed).toMatchObject({ parseStatus: 'parsed', lineCount: 0, symbols: [], chunks: [] });
  });

  it('keeps a file of blank lines and comments as one chunk', async () => {
    const source = '\n\n// nothing here yet\n\n';
    const parsed = await parseFile('src/todo.ts', bytes(source));

    expect(parsed.chunks.map((chunk) => chunk.chunkType)).toEqual(['module_preamble']);
    expectExactCover(parsed, source);
  });

  it('normalises Windows line endings and drops a byte order mark', async () => {
    const parsed = await parseFile(
      'src/win.ts',
      bytes('﻿export function a() {\r\n  return 1;\r\n}\r\n'),
    );

    expect(parsed.lineCount).toBe(3);
    expect(parsed.chunks[0]?.content).toBe('export function a() {\n  return 1;\n}');
  });
});

describe('languages without a grammar', () => {
  it('are chunked in windows of 60 lines that overlap by 10', async () => {
    const source = Array.from(
      { length: 150 },
      (_unused, number) => `line ${String(number + 1)}`,
    ).join('\n');
    const parsed = await parseFile('main.go', bytes(source));

    expect(parsed).toMatchObject({ parseStatus: 'fallback', parserFailed: false, symbols: [] });
    expect(parsed.chunks.map((chunk) => [chunk.chunkType, chunk.startLine, chunk.endLine])).toEqual(
      [
        ['text', 1, 60],
        ['text', 51, 110],
        ['text', 101, 150],
      ],
    );
    expect(parsed.chunks[1]?.content.split('\n')[0]).toBe('line 51');
    expect(parsed.chunks[1]?.contextHeader).toBe('// File: main.go\n// Lines: 51-110');
  });

  it('are one chunk when they are short', async () => {
    const parsed = await parseFile('Dockerfile', bytes('FROM node:24\nCMD ["node"]\n'));

    expect(parsed.chunks.map((chunk) => [chunk.startLine, chunk.endLine])).toEqual([[1, 2]]);
  });

  it('take fewer lines per window when the lines are very long', async () => {
    const source = Array.from({ length: 40 }, () => 'x'.repeat(2000)).join('\n');
    const parsed = await parseFile('data.csv', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(1);
    expect(parsed.chunks.every((chunk) => chunk.content.length <= MAX_CHUNK_CHARACTERS)).toBe(true);
    expect(parsed.chunks[parsed.chunks.length - 1]?.endLine).toBe(40);
  });
});

describe('Markdown', () => {
  it('is chunked by heading, with the trail of headings in the context', async () => {
    const long = 'A sentence that goes on for a while so that the section has some size. '.repeat(
      12,
    );
    const source = [
      '# Guide',
      long,
      '## Install',
      long,
      '```bash',
      '# not a heading',
      '```',
      '### Windows',
      long,
      '# Appendix',
      long,
      '',
    ].join('\n');
    const parsed = await parseFile('docs/guide.md', bytes(source));

    expect(parsed.parseStatus).toBe('fallback');
    expect(parsed.chunks.map((chunk) => chunk.chunkType)).toEqual(['doc', 'doc', 'doc', 'doc']);
    expect(parsed.chunks.map((chunk) => chunk.contextHeader.split('\n')[1])).toEqual([
      '// Heading: Guide',
      '// Heading: Guide > Install',
      '// Heading: Guide > Install > Windows',
      '// Heading: Appendix',
    ]);
    expect(parsed.chunks[1]?.content).toContain('# not a heading');
    expectExactCover(parsed, source);
  });

  it('merges small sections and covers text before the first heading', async () => {
    const { parsed, source } = await parseFixture('guide.md');

    expect(parsed.chunks).toHaveLength(1);
    expect(parsed.chunks[0]).toMatchObject({ chunkType: 'doc', startLine: 1 });
    expectExactCover(parsed, source);
  });

  it('splits a long section at blank lines', async () => {
    const paragraph = `${'Words and more words to fill a paragraph of reasonable length. '.repeat(10)}\n\n`;
    const source = `# Long\n\n${paragraph.repeat(12)}`;
    const parsed = await parseFile('LONG.MD', bytes(source));

    expect(parsed.chunks.length).toBeGreaterThan(1);
    expect(parsed.chunks.every((chunk) => chunk.tokenEstimate <= 900)).toBe(true);
    expect(parsed.chunks.every((chunk) => chunk.contextHeader.endsWith('// Heading: Long'))).toBe(
      true,
    );
    expectExactCover(parsed, source);
  });
});

describe('secrets', () => {
  it('are replaced before parsing, so no chunk, signature or doc comment carries one', async () => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
    const source = [
      `/** Use ${token} to call the API. */`,
      `export const API_TOKEN = '${token}';`,
      'export function call() {',
      `  return fetch('https://example.test', { headers: { authorization: '${token}' } });`,
      '}',
      '',
    ].join('\n');
    const parsed = await parseFile('src/api.ts', bytes(source));
    const everything = JSON.stringify(parsed);

    expect(parsed.redactions).toBe(3);
    expect(everything).not.toContain(token);
    expect(parsed.symbols[0]).toMatchObject({
      signature: "const API_TOKEN = '[REDACTED]'",
      docstring: 'Use [REDACTED] to call the API.',
    });
    expect(parsed.lineCount).toBe(5);
  });

  it('keep line numbers intact when a secret spans several lines', async () => {
    const source = [
      'const key = `-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA1234567890',
      'abcdefghijklmnopqrstuvwxyz',
      '-----END RSA PRIVATE KEY-----`;',
      'export function after() {}',
      '',
    ].join('\n');
    const parsed = await parseFile('src/key.ts', bytes(source));

    expect(parsed.lineCount).toBe(5);
    expect(parsed.symbols.find((symbol) => symbol.name === 'after')?.startLine).toBe(5);
    expect(JSON.stringify(parsed)).not.toContain('MIIEowIBAAKCAQEA');
  });

  it('are replaced in files without a grammar too', async () => {
    const parsed = await parseFile(
      'deploy.yaml',
      bytes('db_password: Xk29fjQ8vLm3Zp0aWr7T\nname: app\n'),
    );

    expect(parsed.chunks[0]?.content).toBe('db_password: [REDACTED]\nname: app');
  });
});
