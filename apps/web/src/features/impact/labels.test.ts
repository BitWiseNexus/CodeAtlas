import { IMPACT_MAX_PATHS, type AffectedFile } from '@codeatlas/shared';
import { describe, expect, it } from 'vitest';
import { HELPER_FILE, IMPACT, INDEX_FILE, MAIN_FILE, REPOSITORY } from '../../test/fixtures';
import {
  IMPACT_DIAGRAM_FILES,
  chainPaths,
  diagramPath,
  distanceLabel,
  explanationCanBeRetried,
  explanationNote,
  groupAffected,
  impactAddress,
  impactDiagram,
  impactSummary,
  importText,
  moduleName,
  readSelection,
  selectionKey,
  usesText,
} from './labels';

const ID = REPOSITORY.id;

function entryAt(index: number): AffectedFile {
  const entry = IMPACT.affected[index];
  if (entry === undefined) {
    throw new Error(`The fixture has no affected file ${index}`);
  }
  return entry;
}

describe('the selection in the address', () => {
  it('reads the files and the depth', () => {
    expect(readSelection(new URLSearchParams('path=src/a.ts&path=/src/b.ts&depth=5'))).toEqual({
      paths: ['src/a.ts', 'src/b.ts'],
      maxDepth: 5,
    });
    expect(readSelection(new URLSearchParams(''))).toEqual({ paths: [], maxDepth: 3 });
  });

  it('drops what is not a path inside the repository, and repeats', () => {
    const params = new URLSearchParams();
    for (const path of ['src/a.ts', '../outside.ts', 'src/a.ts', '', '/', 'src/../../x']) {
      params.append('path', path);
    }
    expect(readSelection(params).paths).toEqual(['src/a.ts']);
  });

  it('takes no more files than one analysis does, and only a depth the API accepts', () => {
    const params = new URLSearchParams();
    for (let index = 0; index < IMPACT_MAX_PATHS + 3; index += 1) {
      params.append('path', `src/f${index}.ts`);
    }
    expect(readSelection(params).paths).toHaveLength(IMPACT_MAX_PATHS);

    for (const depth of ['0', '6', '2.5', 'deep', '']) {
      expect(readSelection(new URLSearchParams({ depth })).maxDepth).toBe(3);
    }
  });

  it('writes an address that reads back as the same selection', () => {
    const selection = { paths: ['src/a b.ts', 'src/ü&x=1.ts'], maxDepth: 2 };
    const address = impactAddress(ID, selection);

    expect(address).toBe(
      `/repos/${ID}/impact?path=src%2Fa+b.ts&path=src%2F%C3%BC%26x%3D1.ts&depth=2`,
    );
    expect(readSelection(new URLSearchParams(address.split('?')[1]))).toEqual(selection);
    expect(impactAddress(ID, { paths: [], maxDepth: 3 })).toBe(`/repos/${ID}/impact`);
    expect(impactAddress(ID, { paths: ['a.ts'], maxDepth: 3 })).toBe(
      `/repos/${ID}/impact?path=a.ts`,
    );
  });

  it('tells selections apart by files and depth, not by the order of the files', () => {
    const key = selectionKey({ paths: ['b.ts', 'a.ts'], maxDepth: 3 });
    expect(selectionKey({ paths: ['a.ts', 'b.ts'], maxDepth: 3 })).toBe(key);
    expect(selectionKey({ paths: ['a.ts', 'b.ts'], maxDepth: 4 })).not.toBe(key);
    expect(selectionKey({ paths: ['a.ts'], maxDepth: 3 })).not.toBe(key);
  });
});

describe('the result in words', () => {
  it('sums up how many files, in how many directories, how far away', () => {
    expect(impactSummary(IMPACT)).toBe(
      '3 files may be affected, in 2 directories, up to 3 imports away.',
    );
    expect(
      impactSummary({
        ...IMPACT,
        affectedCount: 1,
        distances: [{ distance: 1, files: 1 }],
        modules: [{ path: 'src', files: 1, nearest: 1 }],
      }),
    ).toBe('1 file may be affected, in 1 directory, all importing a changed file directly.');
  });

  it('says so when nothing imports the files, or none of them is known', () => {
    const none = { ...IMPACT, affectedCount: 0, distances: [], modules: [] };
    expect(impactSummary(none)).toBe(
      'No other file imports this file, as far as the index can tell.',
    );
    expect(impactSummary({ ...none, changed: [HELPER_FILE, MAIN_FILE] })).toBe(
      'No other file imports these files, as far as the index can tell.',
    );
    expect(impactSummary({ ...none, changed: [] })).toBe(
      'None of the chosen paths is a file of the index, so there is nothing to follow.',
    );
  });

  it('names distances and directories', () => {
    expect(distanceLabel(1)).toBe('Import a changed file directly');
    expect(distanceLabel(2)).toBe('2 imports away');
    expect(moduleName('')).toBe('(repository root)');
    expect(moduleName('src/core')).toBe('src/core');
  });

  it('groups the files by distance, and within a distance by directory', () => {
    const extra: AffectedFile = {
      ...entryAt(0),
      file: { id: '0193a5c2-7b1e-7c3a-9f00-0000000000f9', path: 'lib/x.ts', language: null },
      module: 'lib',
    };
    const groups = groupAffected([...IMPACT.affected, extra]);

    expect(
      groups.map((group) => [
        group.distance,
        group.files,
        group.modules.map((module) => [module.path, module.files.map((file) => file.file.path)]),
      ]),
    ).toEqual([
      [
        1,
        2,
        [
          ['lib', ['lib/x.ts']],
          ['src', ['src/service.ts']],
        ],
      ],
      [2, 1, [['src', ['src/main.ts']]]],
      [3, 1, [['', ['index.ts']]]],
    ]);
  });

  it('gives the way from a file to the changed one, step by step', () => {
    const byId = new Map(IMPACT.affected.map((entry) => [entry.file.id, entry]));

    expect(chainPaths(entryAt(2), byId)).toEqual([
      'index.ts',
      'src/main.ts',
      'src/service.ts',
      'src/helper.ts',
    ]);
    expect(chainPaths(entryAt(0), byId)).toEqual(['src/service.ts', 'src/helper.ts']);
  });

  it('describes the import that brings a file in', () => {
    expect(importText(entryAt(1).via)).toBe('imports Greeter, makeGreeter from ./service');
    expect(importText(entryAt(2).via)).toBe('imports ./src/main');
    expect(
      importText({
        ...entryAt(0).via,
        specifiers: ['./helper', '@/helper'],
        importedNames: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
      }),
    ).toBe('imports a, b, c, d, e, f and 2 more from ./helper, @/helper');
  });

  it('lists the symbols a file is known to use, and how many more there are', () => {
    expect(usesText(entryAt(0))).toBe('Uses helper (call)');
    expect(usesText(entryAt(1))).toBe(
      'Uses Greeter (instantiate), Greeter.greet (call) and 2 more',
    );
    expect(usesText({ uses: [{ name: 'User', kind: 'type_ref' }], useCount: 1 })).toBe(
      'Uses User (type ref)',
    );
    expect(usesText(entryAt(2))).toBeNull();
  });
});

describe('the diagram of an impact', () => {
  it('draws the changed files and the affected ones by distance, each pointing at what it imports', () => {
    const diagram = impactDiagram(IMPACT);

    expect(diagram.mermaid).toBe(
      [
        'flowchart LR',
        '  subgraph g0["Changed"]',
        '    n0["src/helper.ts"]',
        '  end',
        '  subgraph g1["Import a changed file directly"]',
        '    n1["src/service.ts"]',
        '  end',
        '  subgraph g2["2 imports away"]',
        '    n2["src/main.ts"]',
        '  end',
        '  subgraph g3["3 imports away"]',
        '    n3["index.ts"]',
        '  end',
        '  n1 --> n0',
        '  n2 --> n1',
        '  n3 --> n2',
        '',
      ].join('\n'),
    );
    expect(diagram).toMatchObject({ shown: 3, listed: 3 });
  });

  it('draws the nearest files only when there are many', () => {
    const many = Array.from({ length: IMPACT_DIAGRAM_FILES + 4 }, (_value, index) => ({
      ...entryAt(0),
      file: {
        id: `0193a5c2-7b1e-7c3a-9f00-${String(index).padStart(12, '0')}`,
        path: `src/f${index}.ts`,
        language: null,
      },
    }));
    const diagram = impactDiagram({ changed: IMPACT.changed, affected: many });

    expect(diagram).toMatchObject({ shown: IMPACT_DIAGRAM_FILES, listed: many.length });
    expect(diagram.mermaid).toContain(
      `n${IMPACT_DIAGRAM_FILES}["src/f${IMPACT_DIAGRAM_FILES - 1}.ts"]`,
    );
    expect(diagram.mermaid).not.toContain(`src/f${IMPACT_DIAGRAM_FILES}.ts`);
  });

  it('keeps a hostile file name inside its label', () => {
    const hostile = {
      ...entryAt(0),
      file: {
        ...INDEX_FILE,
        path: 'a"]; click n0 href "javascript:alert(1)"; b["<img onerror=x>.ts',
      },
    };
    const diagram = impactDiagram({ changed: IMPACT.changed, affected: [hostile] });

    expect(diagram.mermaid).toContain(
      'n1["a#quot;]; click n0 href #quot;javascript:alert(1)#quot;; b[#quot;#lt;img onerror=x#gt;.ts"]',
    );
    expect(diagram.mermaid.split('\n').filter((line) => line.includes('click'))).toHaveLength(1);
  });

  it('shortens a long path from the front, keeping the file name', () => {
    expect(diagramPath('src/a.ts')).toBe('src/a.ts');
    const long = 'apps/api/src/modules/analysis/architecture/very/deep/place/impactService.ts';
    const short = diagramPath(long);
    expect(short).toBe('…/architecture/very/deep/place/impactService.ts');
    expect(short.length).toBeLessThanOrEqual(48);
    // A name too long by itself is left to the diagram's own limit.
    const name = `${'x'.repeat(60)}.ts`;
    expect(diagramPath(`src/${name}`)).toBe(`…/${name}`);
    expect(diagramPath(name)).toBe(name);
  });
});

describe('the explanation', () => {
  it('has nothing to add when there is one, none was asked for, or none is needed', () => {
    for (const status of ['generated', 'not_requested', 'not_needed'] as const) {
      expect(explanationNote(status)).toBeNull();
      expect(explanationCanBeRetried(status)).toBe(false);
    }
  });

  it('says why there is none, and offers another try only where one can help', () => {
    expect(explanationNote('no_ai')).toMatch(/no AI key/);
    expect(explanationNote('no_consent')).toMatch(/Nothing about it was sent/);
    expect(explanationNote('quota_exhausted')).toMatch(/quota is used up/);
    expect(explanationNote('invalid_output')).toMatch(/did not fit/);
    expect(explanationNote('unavailable')).toMatch(/could not be reached/);

    expect(explanationCanBeRetried('no_ai')).toBe(false);
    expect(explanationCanBeRetried('no_consent')).toBe(false);
    for (const status of ['quota_exhausted', 'invalid_output', 'unavailable'] as const) {
      expect(explanationCanBeRetried(status)).toBe(true);
    }
  });
});
