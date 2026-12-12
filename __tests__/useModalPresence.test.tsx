import { act, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ModalPresence } from '../components/ModalPresence';
import { useModalPresence } from '../hooks/useModalPresence';

function PresenceProbe({ open }: { open: boolean }) {
  const { mounted, closing, overlayProps } = useModalPresence(open);
  if (!mounted) return null;
  return (
    <div {...overlayProps} data-testid="overlay" className="modal-overlay">
      <div className="modal-panel" data-testid="panel">
        {closing ? 'closing' : 'open'}
      </div>
    </div>
  );
}

describe('useModalPresence', () => {
  it('keeps the overlay mounted with data-closing while exit animations settle', async () => {
    const finished = Promise.resolve();
    const getAnimations = vi.fn(() => [
      {
        finished,
        playState: 'running',
        effect: { getTiming: () => ({ iterations: 1 }) },
      } as unknown as Animation,
    ]);

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(false)}>
            Close
          </button>
          <PresenceProbe open={open} />
        </>
      );
    }

    render(<Harness />);
    const overlay = screen.getByTestId('overlay');
    Object.defineProperty(overlay, 'getAnimations', {
      configurable: true,
      value: getAnimations,
    });

    await act(async () => {
      screen.getByRole('button', { name: 'Close' }).click();
    });

    expect(screen.getByTestId('overlay')).toHaveAttribute('data-closing');
    expect(screen.getByTestId('panel')).toHaveTextContent('closing');

    await waitFor(() => {
      expect(screen.queryByTestId('overlay')).toBeNull();
    });
    expect(getAnimations).toHaveBeenCalled();
  });
});

describe('ModalPresence', () => {
  it('unmounts children only after close', async () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(false)}>
            Close
          </button>
          <ModalPresence open={open}>
            <div data-testid="child" className="modal-overlay">
              Body
            </div>
          </ModalPresence>
        </>
      );
    }

    render(<Harness />);
    expect(screen.getByTestId('child')).toBeInTheDocument();

    await act(async () => {
      screen.getByRole('button', { name: 'Close' }).click();
    });

    await waitFor(() => {
      expect(screen.queryByTestId('child')).toBeNull();
    });
  });
});
