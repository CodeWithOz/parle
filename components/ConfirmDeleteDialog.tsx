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

const EXIT_FAILSAFE_MS = 2000;

let supportsDisplayTransition: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit(): boolean {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

function runningAnimations(element: HTMLElement): Animation[] {
  if (typeof element.getAnimations !== 'function') return [];
  return element.getAnimations({ subtree: true }).filter((animation) => {
    const effect = animation.effect;
    if (effect && 'getTiming' in effect) {
      const iterations = effect.getTiming().iterations;
      if (iterations === Infinity) return false;
    }
    return animation.playState === 'running' || animation.pending;
  });
}

function waitForExit(element: HTMLElement): Promise<void> {
  const animations = runningAnimations(element);
  if (animations.length === 0) return Promise.resolve();
  return Promise.race([
    Promise.allSettled(animations.map((animation) => animation.finished)).then(() => undefined),
    new Promise<void>((resolve) => {
      setTimeout(resolve, EXIT_FAILSAFE_MS);
    }),
  ]);
}

function closeNow(dialog: HTMLDialogElement, value: string) {
  if (!dialog.open) return;
  if (typeof dialog.close === 'function') {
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
  const closingRef = useRef(false);
  const beginCloseRef = useRef<(value: 'delete' | 'cancel') => void>(() => {});
  onConfirmRef.current = onConfirm;
  onCancelRef.current = onCancel;

  const choose = (confirmed: boolean) => {
    beginCloseRef.current(confirmed ? 'delete' : 'cancel');
  };

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;

    let ignoreClose = false;
    let settled = false;
    closingRef.current = false;

    const settle = (
      confirmed: boolean,
      confirm = onConfirmRef.current,
      cancel = onCancelRef.current,
    ) => {
      if (settled) return;
      settled = true;
      dialog.returnValue = '';
      if (confirmed) confirm();
      else cancel();
    };

    const beginClose = (value: 'delete' | 'cancel') => {
      if (closingRef.current) return;
      closingRef.current = true;
      dialog.returnValue = value;
      // Bind this close to the callbacks that belong to the scenario being
      // confirmed, so a later render cannot redirect the result.
      const confirm = onConfirmRef.current;
      const cancel = onCancelRef.current;

      const finish = () => {
        dialog.removeAttribute('data-closing');
        closeNow(dialog, value);
        settle(value === 'delete', confirm, cancel);
      };

      if (supportsTopLayerExit()) {
        closeNow(dialog, value);
      } else {
        dialog.setAttribute('data-closing', '');
      }

      void dialog.getBoundingClientRect();
      if (runningAnimations(dialog).length === 0) {
        finish();
        return;
      }
      void waitForExit(dialog).then(finish);
    };
    beginCloseRef.current = beginClose;

    const handleClose = () => {
      if (ignoreClose || closingRef.current) return;
      settle(dialog.returnValue === 'delete');
    };
    const handleCancel = (event: Event) => {
      event.preventDefault();
      beginClose('cancel');
    };
    dialog.addEventListener('close', handleClose);
    dialog.addEventListener('cancel', handleCancel);
    // Let the closed dialog style exist for one frame so @starting-style can
    // transition opacity and translate on entry, matching the other modals.
    const openFrame = requestAnimationFrame(() => {
      if (!dialog.isConnected || closingRef.current) return;
      openModal(dialog);
      dialog.querySelector<HTMLElement>('[data-confirm-cancel]')?.focus();
    });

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
      if (pressedOutside && isOutside(event)) beginClose('cancel');
    };
    if (!supportsClosedBy) {
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
    }

    return () => {
      cancelAnimationFrame(openFrame);
      ignoreClose = true;
      beginCloseRef.current = () => {};
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('cancel', handleCancel);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
      if (dialog.open && !closingRef.current) closeNow(dialog, 'cancel');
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
