import { labellingOutcomeSchema, type ArchitectureShape } from '@codeatlas/shared';
import { describe, expect, it } from 'vitest';
import { ARCHITECTURE_ARTIFACT, ARCHITECTURE_DATA, REPOSITORY } from '../../test/fixtures';
import {
  architecturePath,
  breadcrumbs,
  diagramSummary,
  directoryName,
  labellingCanBeRetried,
  labellingNote,
  liveView,
  readDirectory,
  runDirectory,
  storedView,
} from './labels';

const SHAPE: ArchitectureShape = {
  depth: 1,
  nodes: [
    { path: 'apps/api', fileCount: 3, incoming: 0, outgoing: 0 },
    { path: 'apps/api/src', fileCount: 37, incoming: 4, outgoing: 1 },
    { path: 'apps/api/test', fileCount: 5, incoming: 1, outgoing: 4 },
  ],
  edges: [
    { source: 'apps/api/src', target: 'apps/api/test', weight: 1 },
    { source: 'apps/api/test', target: 'apps/api/src', weight: 4 },
  ],
  truncated: false,
};

describe('readDirectory', () => {
  it('reads the directory of an address, without slashes around it', () => {
    expect(readDirectory(null)).toBe('');
    expect(readDirectory('')).toBe('');
    expect(readDirectory('apps/api')).toBe('apps/api');
    expect(readDirectory('/apps/api/')).toBe('apps/api');
  });

  it('refuses what is not a path inside the repository', () => {
    expect(readDirectory('../secrets')).toBeNull();
    expect(readDirectory('apps/../..')).toBeNull();
    expect(readDirectory('a\u0000b')).toBeNull();
    expect(readDirectory('x'.repeat(1025))).toBeNull();
  });
});

describe('architecturePath', () => {
  it('puts the directory in the query string, encoded', () => {
    expect(architecturePath(REPOSITORY.id, '')).toBe(`/repos/${REPOSITORY.id}/architecture`);
    expect(architecturePath(REPOSITORY.id, 'apps/api')).toBe(
      `/repos/${REPOSITORY.id}/architecture?path=apps%2Fapi`,
    );
    expect(architecturePath(REPOSITORY.id, 'a b&c=d#e')).toBe(
      `/repos/${REPOSITORY.id}/architecture?path=a%20b%26c%3Dd%23e`,
    );
  });
});

describe('liveView', () => {
  it('names directories by where they are, as an unlabelled stored diagram does', () => {
    const view = liveView(SHAPE, 'apps/api');

    expect(view.source).toBe('live');
    expect(view.nodes.map((node) => [node.key, node.label, node.name])).toEqual([
      ['n0', '(files in apps/api)', null],
      ['n1', 'src', null],
      ['n2', 'test', null],
    ]);
    expect(view.mermaid).toBe(
      [
        'flowchart LR',
        '  n0["(files in apps/api)"]',
        '  n1["src"]',
        '  n2["test"]',
        '  n1 --> n2',
        '  n2 -->|4| n1',
        '',
      ].join('\n'),
    );
    expect(view.groups).toEqual([]);
    expect(view.narrative).toBeNull();
    // The dependency graph says nothing about packages.
    expect(view.externalPackages).toBeNull();
  });

  it('keeps a hostile directory name inside its label', () => {
    const view = liveView(
      {
        depth: 1,
        nodes: [
          { path: 'x"]; click n0 call alert(1); y["', fileCount: 1, incoming: 0, outgoing: 0 },
        ],
        edges: [],
        truncated: false,
      },
      '',
    );

    expect(view.mermaid.split('\n')).toEqual([
      'flowchart LR',
      '  n0["x#quot;]; click n0 call alert(1); y[#quot;"]',
      '',
    ]);
  });
});

describe('storedView', () => {
  it('shows the stored text and data as they are', () => {
    const view = storedView({ artifact: ARCHITECTURE_ARTIFACT, data: ARCHITECTURE_DATA });

    expect(view.source).toBe('stored');
    expect(view.mermaid).toBe(ARCHITECTURE_ARTIFACT.content);
    expect(view.nodes).toBe(ARCHITECTURE_DATA.nodes);
    expect(view.groups).toBe(ARCHITECTURE_DATA.groups);
    expect(view.externalPackages).toBe(ARCHITECTURE_DATA.externalPackages);
    expect(view.narrative).toBe(ARCHITECTURE_DATA.narrative);
  });
});

describe('diagramSummary', () => {
  it('counts directories and import statements, not arrows', () => {
    expect(diagramSummary(liveView(SHAPE, 'apps/api'))).toBe(
      '3 directories and 5 imports between them',
    );
    expect(
      diagramSummary({
        nodes: liveView(SHAPE, 'apps/api').nodes.slice(0, 1),
        edges: [{ source: 'a', target: 'b', weight: 1 }],
      }),
    ).toBe('1 directory and 1 import between them');
  });
});

describe('breadcrumbs', () => {
  it('lists the steps down to a directory with their paths', () => {
    expect(breadcrumbs('')).toEqual([]);
    expect(breadcrumbs('apps/api/src')).toEqual([
      { name: 'apps', path: 'apps' },
      { name: 'api', path: 'apps/api' },
      { name: 'src', path: 'apps/api/src' },
    ]);
  });
});

describe('run and directory names', () => {
  it('reads the directory a run draws', () => {
    expect(runDirectory({ scope: null })).toBe('');
    expect(runDirectory({ scope: { pathPrefix: 'apps/api' } })).toBe('apps/api');
  });

  it('calls the root the whole repository', () => {
    expect(directoryName('')).toBe('the whole repository');
    expect(directoryName('apps/api')).toBe('apps/api');
  });
});

describe('labellingNote', () => {
  it('says nothing for a diagram that has names or needs none', () => {
    expect(labellingNote('labelled')).toBeNull();
    expect(labellingNote('not_needed')).toBeNull();
    expect(labellingCanBeRetried('labelled')).toBe(false);
    expect(labellingCanBeRetried('not_needed')).toBe(false);
  });

  it('explains every other outcome and offers another try', () => {
    const others = labellingOutcomeSchema.options.filter(
      (outcome) => outcome !== 'labelled' && outcome !== 'not_needed',
    );
    expect(others).toHaveLength(5);
    for (const outcome of others) {
      expect(labellingNote(outcome)).toMatch(/shown by path only/);
      expect(labellingCanBeRetried(outcome)).toBe(true);
    }
  });

  it('says that nothing was sent about a private repository without the agreement', () => {
    expect(labellingNote('no_consent')).toMatch(/Nothing about it was sent to the AI service/);
  });
});
