import React from 'react';
import { useModalPresence } from '../hooks/useModalPresence';

interface ModalPresenceProps {
  open: boolean;
  children: React.ReactNode;
}

/**
 * Delays unmounting children until overlay/panel CSS exit transitions finish.
 * Children should use `.modal-overlay` / `.modal-panel` (see index.css).
 */
export const ModalPresence: React.FC<ModalPresenceProps> = ({ open, children }) => {
  const { mounted, closing, rootRef } = useModalPresence(open);

  if (!mounted) return null;

  return (
    <div
      ref={rootRef}
      data-modal-presence=""
      {...(closing ? { 'data-closing': '' as const } : {})}
    >
      {children}
    </div>
  );
};
