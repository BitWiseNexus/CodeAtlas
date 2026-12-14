import { render, screen, waitFor } from '@testing-library/react';
import mermaid from 'mermaid';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Mermaid } from './Mermaid';

// jsdom cannot lay a diagram out, so the library is replaced; `Mermaid.parser.test.ts`
// runs the real one on the text.
vi.mock('mermaid', () => ({
  default: { initialize: vi.fn(), render: vi.fn() },
}));

const renderMock = vi.mocked(mermaid.render);

function svgFor(text: string): string {
  return `<svg data-text="${text.length}"><text>${text.length} characters</text></svg>`;
}

beforeEach(() => {
  renderMock.mockReset();
  renderMock.mockImplementation((_id, text) =>
    Promise.resolve({ svg: svgFor(text), diagramType: 'flowchart-v2' }),
  );
});

describe('Mermaid', () => {
  it('draws the text as a picture with a description', async () => {
    render(
      <Mermaid text={'flowchart LR\n  n0["src"]\n'} label="Diagram of the whole repository" />,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Drawing the diagram…');
    const picture = await screen.findByRole('img', { name: 'Diagram of the whole repository' });
    expect(picture.querySelector('svg')).not.toBeNull();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(renderMock).toHaveBeenCalledWith(
      expect.stringMatching(/^codeatlas-diagram-\d+$/),
      'flowchart LR\n  n0["src"]\n',
    );
  });

  it('runs Mermaid in strict mode, set once', async () => {
    // A fresh copy of the component, so that this test sees the library being loaded.
    vi.resetModules();
    const fresh = (await import('mermaid')).default;
    const initializeMock = vi.mocked(fresh.initialize);
    vi.mocked(fresh.render).mockResolvedValue({ svg: '<svg></svg>', diagramType: 'flowchart-v2' });
    const { Mermaid: FreshMermaid } = await import('./Mermaid');

    render(<FreshMermaid text="flowchart LR" label="One" />);
    await screen.findByRole('img', { name: 'One' });
    render(<FreshMermaid text="flowchart TB" label="Two" />);
    await screen.findByRole('img', { name: 'Two' });

    expect(initializeMock).toHaveBeenCalledTimes(1);
    expect(initializeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
      }),
    );
  });

  it('draws again when the text changes, and never shows the earlier picture for it', async () => {
    const view = render(<Mermaid text="flowchart LR" label="Diagram" />);
    const first = await screen.findByRole('img', { name: 'Diagram' });
    expect(first.querySelector('svg')).toHaveAttribute('data-text', '12');

    let finish: (value: { svg: string; diagramType: string }) => void = () => undefined;
    renderMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    view.rerender(<Mermaid text={'flowchart LR\n  n0["a"]'} label="Diagram" />);

    expect(screen.getByRole('status')).toHaveTextContent('Drawing the diagram…');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(renderMock).toHaveBeenCalledTimes(2);
    });
    finish({ svg: svgFor('flowchart LR\n  n0["a"]'), diagramType: 'flowchart-v2' });
    const second = await screen.findByRole('img', { name: 'Diagram' });
    expect(second.querySelector('svg')).toHaveAttribute('data-text', '22');
  });

  it('ignores a drawing that finishes after the text has changed', async () => {
    let finishFirst: (value: { svg: string; diagramType: string }) => void = () => undefined;
    renderMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
    );
    const view = render(<Mermaid text="flowchart LR" label="Diagram" />);
    view.rerender(<Mermaid text="flowchart TB;" label="Diagram" />);

    const picture = await screen.findByRole('img', { name: 'Diagram' });
    expect(picture.querySelector('svg')).toHaveAttribute('data-text', '13');

    finishFirst({ svg: svgFor('flowchart LR'), diagramType: 'flowchart-v2' });
    await waitFor(() => {
      expect(renderMock).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByRole('img').querySelector('svg')).toHaveAttribute('data-text', '13');
  });

  it('says so and shows the text when the diagram cannot be drawn', async () => {
    renderMock.mockRejectedValueOnce(new Error('Parse error on line 2'));
    render(<Mermaid text={'flowchart LR\n  n0[""]'} label="Diagram" />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This diagram could not be drawn. Its Mermaid text is shown instead.',
    );
    expect(screen.getByText(/n0\[""\]/)).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    // Mermaid's own message is not shown.
    expect(screen.queryByText(/Parse error/)).not.toBeInTheDocument();
  });
});
