import { useMemo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';

/** `[S1]`: a citation of a source, as chat answers write them. */
const CITATION = /\[(S[1-9]\d*)\]/g;

/** The parts of a Markdown syntax tree node the citation plugin looks at. */
interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, string> };
}

/**
 * Turns each `[S1]` in ordinary text into a `cite` element carrying the reference, which
 * the page then renders as a link to the source. Text in code is left alone.
 */
function remarkCitations() {
  function split(node: MarkdownNode): MarkdownNode[] {
    const value = node.value ?? '';
    const parts: MarkdownNode[] = [];
    let last = 0;
    for (const match of value.matchAll(CITATION)) {
      const ref = match[1] ?? '';
      if (match.index > last) {
        parts.push({ type: 'text', value: value.slice(last, match.index) });
      }
      parts.push({ type: 'citation', data: { hName: 'cite', hProperties: { dataRef: ref } } });
      last = match.index + match[0].length;
    }
    if (parts.length === 0) {
      return [node];
    }
    if (last < value.length) {
      parts.push({ type: 'text', value: value.slice(last) });
    }
    return parts;
  }

  function walk(node: MarkdownNode): void {
    if (node.children === undefined) {
      return;
    }
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text') {
        return split(child);
      }
      walk(child);
      return [child];
    });
  }

  return (tree: MarkdownNode) => {
    walk(tree);
  };
}

/**
 * Only absolute `https:` addresses survive; anything else (`javascript:`, `data:`, plain
 * `http:`, relative paths) becomes empty and the link is shown as text.
 */
function safeUrl(url: string): string {
  try {
    return new URL(url).protocol === 'https:' ? url : '';
  } catch {
    return '';
  }
}

const COMPONENTS: Components = {
  a({ href, children }) {
    if (href === undefined || href === '') {
      return <span>{children}</span>;
    }
    return (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    );
  },
  // An image is never loaded: its address could carry data out of the page to anyone who
  // planted it in a repository. Its description is shown instead.
  img({ alt }) {
    return alt ? <span className="text-slate-400">[image: {alt}]</span> : null;
  },
};

interface MarkdownProps {
  /** Markdown from an untrusted source: an AI answer, or text from a repository. */
  children: string;
  /**
   * Renders a citation such as `[S1]` in the text. Without it citations stay as written;
   * returning `null` leaves one out.
   */
  renderCitation?: (ref: string) => ReactNode;
}

/**
 * Renders Markdown safely. HTML in the text is shown as text, never interpreted; links
 * work only for `https:` addresses and open in a new tab without access to this page;
 * images are not loaded. Code blocks that name their language are highlighted, by a
 * library that produces elements rather than HTML.
 */
export function Markdown({ children, renderCitation }: MarkdownProps) {
  const components = useMemo<Components>(
    () =>
      renderCitation === undefined
        ? COMPONENTS
        : {
            ...COMPONENTS,
            cite({ node }) {
              const ref = node?.properties['dataRef'];
              return typeof ref === 'string' ? renderCitation(ref) : null;
            },
          },
    [renderCitation],
  );

  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={renderCitation === undefined ? [remarkGfm] : [remarkGfm, remarkCitations]}
        rehypePlugins={[rehypeHighlight]}
        urlTransform={safeUrl}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
