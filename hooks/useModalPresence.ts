import { useEffect, useRef, useState, type RefObject } from 'react';

const EXIT_FAILSAFE_MS = 2000;

export type ModalOverlayProps = {
  ref: RefObject<HTMLDivElement | null>;
  'data-closing'?: '';
};

/**
 * Keeps a modal mounted through its CSS exit transition.
 * Spread `overlayProps` on the fixed overlay root (`.modal-overlay`) so
 * `data-closing` can drive the fade/slide-out before unmount.
 */
export function useModalPresence(open: boolean): {
  mounted: boolean;
  closing: boolean;
  rootRef: RefObject<HTMLDivElement | null>;
  overlayProps: ModalOverlayProps;
} {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeGenerationRef = useRef(0);
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;

  useEffect(() => {
    if (open) {
      closeGenerationRef.current += 1;
      setMounted(true);
      setClosing(false);
      return;
    }

    if (!mountedRef.current) return;

    setClosing(true);
    const generation = ++closeGenerationRef.current;
    const root = rootRef.current;

    let cancelled = false;
    void (async () => {
      // Let React commit data-closing before reading animations.
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      });
      if (cancelled || generation !== closeGenerationRef.current) return;

      // Ignore infinite decorative loops (e.g. Invisible Ink) so exit can finish.
      const animations =
        root && typeof root.getAnimations === 'function'
          ? root.getAnimations({ subtree: true }).filter((animation) => {
              const effect = animation.effect;
              if (effect && 'getTiming' in effect) {
                const iterations = effect.getTiming().iterations;
                if (iterations === Infinity) return false;
              }
              return animation.playState === 'running' || animation.playState === 'pending';
            })
          : [];
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((animation) => animation.finished)),
          new Promise<void>((resolve) => {
            setTimeout(resolve, EXIT_FAILSAFE_MS);
          }),
        ]);
      }

      if (cancelled || generation !== closeGenerationRef.current) return;
      setMounted(false);
      setClosing(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [open]);

  const overlayProps: ModalOverlayProps = {
    ref: rootRef,
    ...(closing ? { 'data-closing': '' as const } : {}),
  };

  return { mounted, closing, rootRef, overlayProps };
}
