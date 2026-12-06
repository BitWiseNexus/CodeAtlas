import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Modal } from './Modal';

function renderModal() {
  const onClose = vi.fn();
  render(
    <Modal title="Disconnect octocat/Hello-World?" onClose={onClose}>
      <button type="button">Inside</button>
    </Modal>,
  );
  return onClose;
}

describe('Modal', () => {
  it('is a labelled modal dialog that takes focus when it opens', () => {
    renderModal();

    const dialog = screen.getByRole('dialog', { name: 'Disconnect octocat/Hello-World?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Inside' })).toBeInTheDocument();
  });

  it('closes on Escape, on the close button and on a click outside', () => {
    const onClose = renderModal();
    const dialog = screen.getByRole('dialog');

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.mouseDown(dialog.parentElement as HTMLElement);

    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('stays open for other keys and for clicks inside it', () => {
    const onClose = renderModal();

    fireEvent.keyDown(document, { key: 'Enter' });
    fireEvent.mouseDown(screen.getByRole('dialog'));
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Inside' }));

    expect(onClose).not.toHaveBeenCalled();
  });

  it('stops listening for Escape once it is closed', () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <Modal title="Title" onClose={onClose}>
        content
      </Modal>,
    );

    unmount();
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).not.toHaveBeenCalled();
  });
});
