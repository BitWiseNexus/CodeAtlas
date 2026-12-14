/**
 * Turns a graph into Mermaid flowchart text. Used for stored diagrams by the API and for
 * diagrams drawn on the fly by the web app, so both look the same.
 *
 * Nothing in the input reaches the text unescaped: node and group names in the text are
 * made here (`n0`, `g0`, ...), never taken from a path, and every label is flattened to
 * one line, shortened and written with Mermaid's entity codes for the characters that
 * could end it or be read as markup. The output is the same for the same input.
 */

/** Longest label drawn, in characters. */
export const MERMAID_LABEL_LIMIT = 80;

export interface MermaidNode {
  /** What edges and groups refer to, e.g. a path. Never written into the text. */
  id: string;
  label: string;
}

export interface MermaidEdge {
  source: string;
  target: string;
  /** Shown on the arrow when greater than one. */
  weight: number;
}

export interface MermaidGroup {
  label: string;
  /** IDs of nodes; a node already in an earlier group, or not in the diagram, is ignored. */
  nodes: readonly string[];
}

export interface MermaidGraph {
  nodes: readonly MermaidNode[];
  edges: readonly MermaidEdge[];
  groups?: readonly MermaidGroup[];
}

/** The name of the node at this position of `nodes` in the text. */
export function mermaidNodeKey(index: number): string {
  return `n${index}`;
}

/** The name of the group at this position of `groups` in the text. */
export function mermaidGroupKey(index: number): string {
  return `g${index}`;
}

const ENTITIES: Readonly<Record<string, string>> = {
  '#': '#35;',
  '"': '#quot;',
  '&': '#38;',
  '<': '#lt;',
  '>': '#gt;',
  '`': '#96;',
  '|': '#124;',
  // Mermaid looks for `%%{...}%%` directives anywhere in the text, labels included.
  '%': '#37;',
};

/**
 * A label as Mermaid may read it inside `["..."]`: one line, at most
 * `MERMAID_LABEL_LIMIT` characters, with every character that could close the label,
 * start an entity, a directive, a Markdown string or markup written as an entity code.
 */
export function escapeMermaidLabel(text: string): string {
  // Control characters and line breaks (`\s` includes the Unicode line and paragraph
  // separators) would end the statement.
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
  // Counted by code points, so a character outside the basic plane is never cut in half.
  const characters = Array.from(flat);
  const short =
    characters.length > MERMAID_LABEL_LIMIT
      ? `${characters.slice(0, MERMAID_LABEL_LIMIT - 1).join('')}…`
      : flat;
  return short.replace(/[#"&<>`|%]/g, (character) => ENTITIES[character] ?? '');
}

/** Drawn for a name that has nothing to show, e.g. a directory called " ". */
export const MERMAID_EMPTY_LABEL = '(no name)';

/** The label between its quotes. Never empty: Mermaid's parser refuses `[""]`. */
function quoted(label: string): string {
  return escapeMermaidLabel(label) || MERMAID_EMPTY_LABEL;
}

/** The diagram as Mermaid flowchart text, left to right. */
export function toMermaid(graph: MermaidGraph): string {
  const keys = new Map<string, string>();
  graph.nodes.forEach((node, index) => {
    if (!keys.has(node.id)) {
      keys.set(node.id, mermaidNodeKey(index));
    }
  });

  const lines = ['flowchart LR'];
  const placed = new Set<string>();
  const nodeLine = (node: MermaidNode, indent: string) =>
    `${indent}${keys.get(node.id) ?? ''}["${quoted(node.label)}"]`;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));

  (graph.groups ?? []).forEach((group, index) => {
    const members = group.nodes.flatMap((id) => {
      const node = byId.get(id);
      if (node === undefined || placed.has(id)) {
        return [];
      }
      placed.add(id);
      return [node];
    });
    if (members.length === 0) {
      return;
    }
    lines.push(`  subgraph ${mermaidGroupKey(index)}["${quoted(group.label)}"]`);
    for (const node of members) {
      lines.push(nodeLine(node, '    '));
    }
    lines.push('  end');
  });

  for (const node of graph.nodes) {
    if (!placed.has(node.id)) {
      placed.add(node.id);
      lines.push(nodeLine(node, '  '));
    }
  }

  for (const edge of graph.edges) {
    const source = keys.get(edge.source);
    const target = keys.get(edge.target);
    if (source === undefined || target === undefined || source === target) {
      continue;
    }
    const weight = Number.isSafeInteger(edge.weight) && edge.weight > 1 ? `|${edge.weight}|` : '';
    lines.push(`  ${source} -->${weight} ${target}`);
  }

  return `${lines.join('\n')}\n`;
}
