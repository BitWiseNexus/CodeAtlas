import { useEffect, useState } from 'react';

type MermaidApi = (typeof import('mermaid'))['default'];

let loading: Promise<MermaidApi> | null = null;
let drawn = 0;

/**
 * Loads Mermaid when a diagram is first shown (it is large) and configures it once.
 *
 * - `securityLevel: 'strict'`: HTML in diagram text is encoded and click handlers are
 *   off. Diagram text cannot change this setting: Mermaid lets it be set here only.
 * - `htmlLabels: true`: Mermaid's usual labels. Drawn as SVG text instead, labels show
 *   the entity codes the serializer writes (`&#38;` for `&`) and break in mid-word.
 *   In strict mode a label's text is encoded before it becomes HTML, so a name such as
 *   `<img onerror=…>` is shown as those characters (checked in a real browser).
 * - `suppressErrorRendering`: a diagram that cannot be drawn is reported by this
 *   component, not by an error picture Mermaid adds to the page.
 */
function loadMermaid(): Promise<MermaidApi> {
  loading ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: true,
      suppressErrorRendering: true,
      theme: 'dark',
    });
    return mermaid;
  });
  return loading;
}

type Drawing =
  | { status: 'drawing' }
  | { status: 'drawn'; text: string; svg: string }
  | { status: 'failed'; text: string };

interface MermaidProps {
  /** Mermaid diagram text. */
  text: string;
  /** What the diagram shows, for readers who cannot see it. */
  label: string;
}

/**
 * Draws Mermaid text as a picture. If it cannot be drawn, says so and shows the text.
 *
 * The text this application draws is written by its own serializer
 * (`toMermaid` in `@codeatlas/shared`), which keeps every name from a repository or a
 * model inside an escaped label; this component adds Mermaid's strict mode on top.
 */
export function Mermaid({ text, label }: MermaidProps) {
  const [drawing, setDrawing] = useState<Drawing>({ status: 'drawing' });

  useEffect(() => {
    let current = true;
    drawn += 1;
    // Mermaid uses the id in CSS selectors, so it must be a plain identifier.
    const id = `codeatlas-diagram-${drawn}`;

    loadMermaid()
      .then((mermaid) => mermaid.render(id, text))
      .then(
        ({ svg }) => {
          if (current) {
            setDrawing({ status: 'drawn', text, svg });
          }
        },
        () => {
          if (current) {
            setDrawing({ status: 'failed', text });
          }
        },
      );

    return () => {
      current = false;
    };
  }, [text]);

  // A drawing of an earlier text is not shown for the new one.
  if (drawing.status === 'drawing' || drawing.text !== text) {
    return (
      <p role="status" className="text-sm text-slate-400">
        Drawing the diagram…
      </p>
    );
  }

  if (drawing.status === 'failed') {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-red-300">
          This diagram could not be drawn. Its Mermaid text is shown instead.
        </p>
        <pre className="overflow-x-auto rounded-md border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-300">
          {text}
        </pre>
      </div>
    );
  }

  return (
    <div
      role="img"
      aria-label={label}
      className="overflow-x-auto [&>svg]:mx-auto [&>svg]:h-auto"
      // The SVG is Mermaid's own output in strict mode, from text written by the
      // application's serializer, which leaves no markup in it. There is no other way to
      // show it.
      dangerouslySetInnerHTML={{ __html: drawing.svg }}
    />
  );
}
