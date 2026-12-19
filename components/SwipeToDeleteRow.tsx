import React, { useEffect, useRef, useState } from 'react';

const LOCK_PX = 8;
const AXIS_DECIDE_PX = 20;
const VERTICAL_DOMINANCE = 1.75;
/** Commit once the row has travelled half its own width, including coasting. */
export const SWIPE_COMMIT_RATIO = 0.5;
/** Exponential decay rate (1/ms) for the flick that continues after release. */
const COAST_DECAY = 0.006;
const MAX_VELOCITY = 2.5;
const MIN_VELOCITY_DT = 8;
/** A pause this long before release means the flick has already stopped. */
const HOLD_MS = 80;
const SNAP_MS = 180;
const COLLAPSE_MS = 220;

function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3;
}

/** Stronger settle than cubic, so the row eases into the far edge instead of hitting it. */
function easeOutQuart(t: number): number {
  return 1 - (1 - t) ** 4;
}

function slideOffDuration(from: number, width: number): number {
  if (prefersReducedMotion()) return 0;
  const remaining = Math.abs(-width - from);
  if (remaining < 1) return 0;
  return Math.min(520, Math.max(180, remaining * 1.35));
}
const FALLBACK_WIDTH = 280;

interface SwipeToDeleteRowProps {
  children: React.ReactNode;
  /** Ask the user to confirm. Must not delete the row yet. */
  onRequestDelete: () => boolean | Promise<boolean>;
  /** Delete the row after it has faded and collapsed. */
  onDelete: () => boolean | Promise<boolean>;
  disabled?: boolean;
}

interface PointerSample {
  x: number;
  t: number;
}

function clearTextSelection() {
  const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    selection.removeAllRanges();
  }
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function measureWidth(el: HTMLElement): number {
  const measured = Math.max(el.clientWidth, el.getBoundingClientRect().width);
  return measured > 0 ? measured : FALLBACK_WIDTH;
}

function measureHeight(el: HTMLElement): number {
  return el.offsetHeight || el.getBoundingClientRect().height;
}

export function readSwipeVelocity(samples: PointerSample[]): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];

  let holdStart = last;
  for (let i = samples.length - 2; i >= 0; i--) {
    if (samples[i].x !== last.x) break;
    holdStart = samples[i];
  }
  if (last.t - holdStart.t >= HOLD_MS) return 0;

  let start = samples[0];
  for (let i = samples.length - 2; i >= 0; i--) {
    start = samples[i];
    if (last.t - samples[i].t >= MIN_VELOCITY_DT) break;
  }
  const dt = last.t - start.t;
  if (dt < MIN_VELOCITY_DT) return 0;
  const velocity = (last.x - start.x) / dt;
  return Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, velocity));
}

/** Where the row comes to rest after release, in pixels (0 at rest, negative to the left). */
export function projectSwipeRest(offset: number, velocityPxPerMs: number, width: number): number {
  const coast = velocityPxPerMs / COAST_DECAY;
  return Math.max(-width, Math.min(0, offset + coast));
}

export function swipePassesThreshold(rest: number, width: number): boolean {
  return rest <= -width * SWIPE_COMMIT_RATIO + 0.5;
}

/**
 * Choose the gesture axis from the finger travel since pointer down.
 * A left swipe on a phone often starts with some vertical drift, so a
 * gesture stays undecided until the direction is clear. A mostly vertical
 * movement still belongs to the list scroll.
 */
export function decideSwipeAxis(dx: number, dy: number): 'undecided' | 'horizontal' | 'vertical' {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < LOCK_PX && absY < LOCK_PX) return 'undecided';

  if (absY >= 14 && absY > absX * VERTICAL_DOMINANCE && absX < LOCK_PX * 1.5) {
    return 'vertical';
  }

  if (absX >= LOCK_PX && absX >= absY * 0.7) {
    return 'horizontal';
  }

  if (absX < AXIS_DECIDE_PX && absY < AXIS_DECIDE_PX) return 'undecided';

  if (absY > absX * 1.25) return 'vertical';
  return 'horizontal';
}

function shouldHoldHorizontalTouch(dx: number, dy: number, axis: 'undecided' | 'horizontal' | 'vertical'): boolean {
  if (axis === 'horizontal') return true;
  if (axis === 'vertical') return false;
  return dx <= -6 && Math.abs(dx) >= Math.abs(dy) * 0.55;
}

export const SwipeToDeleteRow: React.FC<SwipeToDeleteRowProps> = ({
  children,
  onRequestDelete,
  onDelete,
  disabled = false,
}) => {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const offsetRef = useRef(0);
  const widthRef = useRef(FALLBACK_WIDTH);
  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const pointerIdRef = useRef<number | null>(null);
  const axisRef = useRef<'undecided' | 'horizontal' | 'vertical'>('undecided');
  const activeRef = useRef(false);
  const suppressClickRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const samplesRef = useRef<PointerSample[]>([]);
  const finishGestureRef = useRef<() => void>(() => {});

  const [offsetX, setOffsetX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeProgress, setRemoveProgress] = useState(0);
  const [baseHeight, setBaseHeight] = useState(0);

  const applyOffset = (next: number) => {
    offsetRef.current = next;
    setOffsetX(next);
  };

  const stopAnimation = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const blockSelection = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, input, textarea, a')) return;
      event.preventDefault();
    };
    wrapper.addEventListener('selectstart', blockSelection);
    const holdHorizontalTouch = (event: TouchEvent) => {
      if (!activeRef.current) return;
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - startXRef.current;
      const dy = touch.clientY - startYRef.current;
      if (!shouldHoldHorizontalTouch(dx, dy, axisRef.current)) return;
      if (event.cancelable) event.preventDefault();
    };
    wrapper.addEventListener('touchmove', holdHorizontalTouch, { passive: false });
    const endOutsideRelease = (event: PointerEvent) => {
      if (!activeRef.current || pointerIdRef.current !== event.pointerId) return;
      samplesRef.current.push({ x: offsetRef.current, t: performance.now() });
      if (samplesRef.current.length > 6) samplesRef.current.shift();
      finishGestureRef.current();
    };
    window.addEventListener('pointerup', endOutsideRelease);
    window.addEventListener('pointercancel', endOutsideRelease);
    return () => {
      wrapper.removeEventListener('selectstart', blockSelection);
      wrapper.removeEventListener('touchmove', holdHorizontalTouch);
      window.removeEventListener('pointerup', endOutsideRelease);
      window.removeEventListener('pointercancel', endOutsideRelease);
      stopAnimation();
    };
  }, []);

  const animateOffsetTo = (
    to: number,
    duration: number,
    onDone?: () => void,
    ease: (t: number) => number = easeOutCubic,
  ) => {
    stopAnimation();
    const from = offsetRef.current;
    if (duration <= 0 || prefersReducedMotion() || from === to) {
      applyOffset(to);
      onDone?.();
      return;
    }
    const start = performance.now();
    const tick = () => {
      const t = Math.max(0, Math.min(1, (performance.now() - start) / duration));
      applyOffset(t >= 1 ? to : from + (to - from) * ease(t));
      if (t < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
        onDone?.();
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  const snapBack = () => {
    setRemoving(false);
    setRemoveProgress(0);
    animateOffsetTo(0, SNAP_MS, () => {
      setBaseHeight(0);
      busyRef.current = false;
    });
  };

  const collapseAndDelete = async () => {
    const wrapper = wrapperRef.current;
    const height = wrapper ? measureHeight(wrapper) : 0;
    setBaseHeight(height);
    setRemoving(true);
    setRemoveProgress(0);

    await new Promise<void>((resolve) => {
      if (prefersReducedMotion() || height <= 0) {
        setRemoveProgress(1);
        resolve();
        return;
      }
      const start = performance.now();
      const tick = () => {
        const t = Math.max(0, Math.min(1, (performance.now() - start) / COLLAPSE_MS));
        const eased = 1 - (1 - t) ** 3;
        setRemoveProgress(eased);
        if (t < 1) {
          rafRef.current = requestAnimationFrame(tick);
        } else {
          rafRef.current = null;
          resolve();
        }
      };
      rafRef.current = requestAnimationFrame(tick);
    });

    try {
      const removed = await onDelete();
      if (!removed) snapBack();
      else busyRef.current = false;
    } catch {
      snapBack();
    }
  };

  const confirmThenRemove = async () => {
    try {
      const confirmed = await onRequestDelete();
      if (!confirmed) {
        snapBack();
        return;
      }
      await collapseAndDelete();
    } catch {
      snapBack();
    }
  };

  const finishGesture = () => {
    if (!activeRef.current) return;
    const wasHorizontal = axisRef.current === 'horizontal';
    const velocity = readSwipeVelocity(samplesRef.current);
    activeRef.current = false;
    pointerIdRef.current = null;
    axisRef.current = 'undecided';
    setDragging(false);
    samplesRef.current = [];

    if (!wasHorizontal) {
      applyOffset(0);
      return;
    }

    suppressClickRef.current = true;
    busyRef.current = true;
    const width = widthRef.current;
    const projected = projectSwipeRest(offsetRef.current, velocity, width);

    if (!swipePassesThreshold(projected, width)) {
      snapBack();
      return;
    }

    // Keep sliding to the far edge after release. The confirm dialog waits
    // until that coast finishes, otherwise it would freeze the row in place.
    animateOffsetTo(-width, slideOffDuration(offsetRef.current, width), () => {
      void confirmThenRemove();
    }, easeOutQuart);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // A drag does not always produce the click that would clear this flag.
    if (!activeRef.current) suppressClickRef.current = false;
    if (activeRef.current) return;
    if (disabled || busyRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button')) return;

    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    stopAnimation();
    clearTextSelection();
    activeRef.current = true;
    axisRef.current = 'undecided';
    pointerIdRef.current = e.pointerId;
    startXRef.current = e.clientX;
    startYRef.current = e.clientY;
    widthRef.current = measureWidth(wrapper);
    samplesRef.current = [{ x: offsetRef.current, t: performance.now() }];
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeRef.current || pointerIdRef.current !== e.pointerId) return;

    const dx = e.clientX - startXRef.current;
    const dy = e.clientY - startYRef.current;

    if (axisRef.current === 'undecided') {
      const axis = decideSwipeAxis(dx, dy);
      if (axis === 'undecided') return;
      if (axis === 'vertical') {
        axisRef.current = 'vertical';
        return;
      }
      axisRef.current = 'horizontal';
      clearTextSelection();
      setDragging(true);
      const wrapper = wrapperRef.current;
      if (wrapper && typeof wrapper.setPointerCapture === 'function') {
        try {
          wrapper.setPointerCapture(e.pointerId);
        } catch {
          // Capture is unavailable in some environments (e.g. jsdom).
        }
      }
    }

    if (axisRef.current !== 'horizontal') return;

    e.preventDefault();
    const width = widthRef.current;
    applyOffset(Math.max(-width, Math.min(0, dx)));
    const samples = samplesRef.current;
    samples.push({ x: offsetRef.current, t: performance.now() });
    if (samples.length > 6) samples.shift();
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeRef.current || pointerIdRef.current !== e.pointerId) return;
    const samples = samplesRef.current;
    samples.push({ x: offsetRef.current, t: performance.now() });
    if (samples.length > 6) samples.shift();
    finishGesture();
  };

  const onPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activeRef.current || pointerIdRef.current !== e.pointerId) return;
    const wasHorizontal = axisRef.current === 'horizontal';
    activeRef.current = false;
    pointerIdRef.current = null;
    axisRef.current = 'undecided';
    setDragging(false);
    samplesRef.current = [];
    if (wasHorizontal) {
      busyRef.current = true;
      snapBack();
    } else {
      applyOffset(0);
    }
  };

  finishGestureRef.current = finishGesture;

  const opacity = removing ? 1 - removeProgress : 1;
  const height = removing && baseHeight > 0
    ? Math.max(0, baseHeight * (1 - removeProgress))
    : undefined;

  return (
    <div
      ref={wrapperRef}
      className={`scenario-swipe-row${dragging ? ' is-dragging' : ''}${removing ? ' is-removing' : ''}`}
      data-swipe-row=""
      style={{
        height: height !== undefined ? `${height}px` : undefined,
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={(e) => {
        // Capture moving from a child onto the row bubbles lostpointercapture.
        // That transfer must not end the swipe while the pointer is still down.
        if (e.target !== e.currentTarget) return;
        if (pointerIdRef.current !== e.pointerId) return;
        if (activeRef.current) finishGesture();
      }}
      onKeyDownCapture={() => {
        suppressClickRef.current = false;
      }}
      onClickCapture={(e) => {
        if (!suppressClickRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        suppressClickRef.current = false;
      }}
    >
      <div className="scenario-swipe-row__action" aria-hidden="true">
        <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
          <path fillRule="evenodd" d="M9 2a1 1 0 00-.894.553L7.382 4H4a1 1 0 000 2v10a2 2 0 002 2h8a2 2 0 002-2V6a1 1 0 100-2h-3.382l-.724-1.447A1 1 0 0011 2H9zM7 8a1 1 0 012 0v6a1 1 0 11-2 0V8zm5-1a1 1 0 00-1 1v6a1 1 0 102 0V8a1 1 0 00-1-1z" clipRule="evenodd" />
        </svg>
      </div>
      <div
        className="scenario-swipe-row__content"
        style={{
          translate: `${offsetX}px 0`,
          opacity,
        }}
      >
        {children}
      </div>
    </div>
  );
};
