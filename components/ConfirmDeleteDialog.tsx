import React, { useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

interface ConfirmDeleteDialogProps {
  open: boolean;
  message: string;
  onConfirm: () => void;
  onCancel: () => void;
}

function openModal(dialog: HTMLDialogElement) {
  if (dialog.open) return;
  if (typeof dialog.showModal === 'function') {
    try {
      dialog.showModal();
      return;
    } catch {
      // Some environments expose showModal without implementing the top layer.
    }
  }
  dialog.setAttribute('open', '');
}

function closeModal(dialog: HTMLDialogElement, value: string) {
  if (typeof dialog.close === 'function' && dialog.open) {
    dialog.close(value);
    return;
  }
  dialog.returnValue = value;
  dialog.removeAttribute('open');
  dialog.dispatchEvent(new Event('close'));
}

export const ConfirmDeleteDialog: React.FC<ConfirmDeleteDialogProps> = ({
  open,
  message,
  onConfirm,
  onCancel,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const onConfirmRef = useRef(onConfirm);
  const onCancelRef = useRef(onCancel);
  const settledByChoiceRef = useRef(false);
  onConfirmRef.current = onConfirm;
  onCancelRef.current = onCancel;

  const choose = (confirmed: boolean) => {
    settledByChoiceRef.current = true;
    const dialog = dialogRef.current;
    if (dialog) closeModal(dialog, confirmed ? 'delete' : 'cancel');
    if (confirmed) onConfirmRef.current();
    else onCancelRef.current();
  };

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;

    let ignoreClose = false;
    settledByChoiceRef.current = false;
    const handleClose = () => {
      if (ignoreClose || settledByChoiceRef.current) {
        settledByChoiceRef.current = false;
        return;
      }
      const confirmed = dialog.returnValue === 'delete';
      dialog.returnValue = '';
      if (confirmed) onConfirmRef.current();
      else onCancelRef.current();
    };
    dialog.addEventListener('close', handleClose);
    openModal(dialog);
    dialog.querySelector<HTMLElement>('[data-confirm-cancel]')?.focus();

    const supportsClosedBy = 'closedBy' in HTMLDialogElement.prototype;
    let pressedOutside = false;
    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left
        || event.clientX > rect.right
        || event.clientY < rect.top
        || event.clientY > rect.bottom
      );
    };
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) closeModal(dialog, 'cancel');
    };
    if (!supportsClosedBy) {
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
    }

    return () => {
      ignoreClose = true;
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
      if (dialog.open) {
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      }
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <dialog
      ref={dialogRef}
      className="confirm-delete-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      closedby="any"
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <h1 id={titleId} className="text-lg font-semibold text-parle-navy-900">
        Delete scenario
      </h1>
      <p id={descriptionId} className="mt-2 text-sm text-parle-navy-700">
        {message}
      </p>
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          autoFocus
          data-confirm-cancel=""
          onClick={() => choose(false)}
          className="px-3 py-1.5 rounded-lg bg-parle-navy-100 hover:bg-parle-navy-200 text-parle-navy-900 text-sm font-medium"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => choose(true)}
          className="px-3 py-1.5 rounded-lg bg-parle-red-500 hover:bg-parle-red-600 text-white text-sm font-medium"
        >
          Delete
        </button>
      </div>
    </dialog>,
    document.body,
  );
};
