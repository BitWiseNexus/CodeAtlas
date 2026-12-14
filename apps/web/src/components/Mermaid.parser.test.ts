import { MERMAID_EMPTY_LABEL, toMermaid, type MermaidGraph } from '@codeatlas/shared';
import mermaid from 'mermaid';
import { describe, expect, it } from 'vitest';

/**
 * The serializer's output read by Mermaid's own parser (the real library, not a mock).
 * jsdom cannot lay a diagram out, so nothing is drawn here; what is checked is that
 * Mermaid reads the text as exactly the diagram that was put in.
 */

/** Directory names a repository may really contain: git allows anything but `/` and NUL. */
const HOSTILE = [
  'evil"]; click n0 call alert(1); x["',
  'line\nbreak --> n0',
  '<img src=x onerror=alert(1)>',
  '<script>alert(1)</script>',
  '#quot;already-an-entity#',
  '`markdown` | pipe & amp',
  '%%{init: {"securityLevel": "loose"}}%%',
  '%% a comment',
  'end',
  'subgraph',
  'click n0 href "javascript:alert(1)"',
  'a --> b; style n0 fill:#f00',
  '[brackets] (parens) {braces} ((circle))',
  'ünïcödé 日本語 🙂',
  '',
];

interface ParsedFlowchart {
  getVertices(): Map<string, { text?: string; link?: string; haveCallback?: boolean }>;
  getEdges(): { start: string; end: string; text?: string }[];
  getSubGraphs(): { id: string; title: string; nodes: string[] }[];
  getTooltip(id: string): string | undefined;
}

async function read(text: string): Promise<{ type: string; db: ParsedFlowchart }> {
  // `parse` says only whether the text is valid; the parsed diagram itself is needed here.
  const diagram = await mermaid.mermaidAPI.getDiagramFromText(text);
  return { type: diagram.type, db: diagram.db as unknown as ParsedFlowchart };
}

describe('Mermaid’s parser on the serializer’s output', () => {
  const graph: MermaidGraph = {
    nodes: HOSTILE.map((name, index) => ({ id: `dir${index}`, label: name })),
    edges: [
      { source: 'dir0', target: 'dir1', weight: 1 },
      { source: 'dir1', target: 'dir2', weight: 12 },
      { source: 'dir8', target: 'dir9', weight: 3 },
    ],
    groups: [
      { label: HOSTILE[0] ?? '', nodes: ['dir0', 'dir1'] },
      { label: 'end', nodes: ['dir8', 'dir9'] },
      { label: '%%{init: {"theme": "forest"}}%%', nodes: ['dir6'] },
    ],
  };
  const text = toMermaid(graph);

  it('accepts a diagram whose every name is hostile', async () => {
    await expect(mermaid.parse(text)).resolves.toMatchObject({ diagramType: 'flowchart-v2' });
  });

  it('reads exactly the nodes, edges and groups that were put in', async () => {
    const { db } = await read(text);

    expect([...db.getVertices().keys()].sort()).toEqual(
      HOSTILE.map((_, index) => `n${index}`).sort(),
    );
    expect(db.getEdges().map((edge) => [edge.start, edge.end, edge.text ?? ''])).toEqual([
      ['n0', 'n1', ''],
      ['n1', 'n2', '12'],
      ['n8', 'n9', '3'],
    ]);
    expect(db.getSubGraphs().map((group) => [group.id, [...group.nodes].sort()])).toEqual(
      expect.arrayContaining([
        ['g0', ['n0', 'n1']],
        ['g1', ['n8', 'n9']],
        ['g2', ['n6']],
      ]),
    );
    expect(db.getSubGraphs()).toHaveLength(3);
  });

  it('takes no configuration and no interaction from a name', async () => {
    // A directive in the text shows up in the parse result, as this one does.
    const directive = await mermaid.parse(
      '%%{init: {"theme": "forest"}}%%\nflowchart LR\n  a --> b',
    );
    expect(directive.config).toMatchObject({ theme: 'forest' });
    const parsed = await mermaid.parse(text);
    expect(parsed.config).toEqual({});

    // A `click` statement gives its node a link, a callback or a tooltip, as here.
    const clickable = await read(
      'flowchart LR\n  a --> b\n  click a href "https://example.com" "tip"',
    );
    expect(clickable.db.getVertices().get('a')?.link).toContain('example.com');
    const { db } = await read(text);
    for (const [key, vertex] of db.getVertices()) {
      expect(vertex.link).toBeUndefined();
      expect(vertex.haveCallback).toBeUndefined();
      expect(db.getTooltip(key)).toBeUndefined();
    }
  });

  it('draws a name that is empty once flattened as a placeholder, which the parser needs', async () => {
    const blank = toMermaid({
      nodes: [
        { id: 'a', label: ' \n\t ' },
        { id: 'b', label: 'b' },
      ],
      edges: [{ source: 'a', target: 'b', weight: 1 }],
      groups: [{ label: '', nodes: ['a'] }],
    });

    expect(blank).toContain(`n0["${MERMAID_EMPTY_LABEL}"]`);
    expect(blank).toContain(`g0["${MERMAID_EMPTY_LABEL}"]`);
    await expect(mermaid.parse(blank)).resolves.toMatchObject({ diagramType: 'flowchart-v2' });
    // Without it Mermaid refuses the text.
    await expect(mermaid.parse('flowchart LR\n  n0[""]')).rejects.toThrow();
  });

  it('keeps each name as the text of its own node', async () => {
    const { db } = await read(text);
    const texts = [...db.getVertices().values()].map((vertex) => vertex.text ?? '');

    // Mermaid decodes the entity codes only when it draws; here they are still codes.
    expect(texts.some((label) => label.includes('click n0 call alert(1)'))).toBe(true);
    expect(texts.join('\n')).not.toMatch(/[<>"`|%]/);
  });

  it('accepts a diagram of the size limit', async () => {
    const nodes = Array.from({ length: 40 }, (_, index) => ({
      id: `apps/api/src/modules/m${index}`,
      label: `Module ${index} (modules/m${index})`,
    }));
    const edges = nodes.slice(1).map((node, index) => ({
      source: nodes[index]?.id ?? '',
      target: node.id,
      weight: index + 1,
    }));
    const large = toMermaid({ nodes, edges });

    const { db } = await read(large);
    expect(db.getVertices().size).toBe(40);
    expect(db.getEdges()).toHaveLength(39);
  });
});
