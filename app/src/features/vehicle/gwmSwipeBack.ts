import { useEffect, useRef } from 'react';

const EXCLUDE_SELECTOR = 'input, textarea, select, [contenteditable="true"], dialog[open], [data-no-swipe-back], .gwm-token-bar';

export type SwipeTrace = {
  startX: number; startY: number; endX: number; endY: number; durationMs: number; active: boolean;
};

/**
 * Decide whether a touch ended as a right-swipe back gesture. Supports BOTH left-edge swipes and
 * horizontal right swipes from the middle of the screen (user-requested), while ignoring vertical scroll.
 */
export function isGwmSwipeBackGesture(t: SwipeTrace, viewportWidth = 390): boolean {
  if (!t.active) return false;
  const dx = t.endX - t.startX;
  const dy = Math.abs(t.endY - t.startY);
  if (dx < 48 || t.durationMs > 1500) return false;
  if (dx < dy * 1.25) return false;
  const fromEdge = t.startX <= Math.min(44, viewportWidth * 0.12);
  if (fromEdge) return dx >= 56 || (dx >= 40 && t.durationMs < 280);
  // Middle-of-screen right swipe needs a deliberate horizontal motion.
  return dx >= 88 || (dx >= 64 && t.durationMs < 220);
}

/**
 * Attaches right-swipe back handling for GWM screens (touch gesture + optional native edgeback event).
 * Also exposes window.gwmBack for Android hardware back parity with GwmClimate.
 */
export function useGwmSwipeBack(active: boolean, onBack: () => void) {
  const cbRef = useRef(onBack);
  cbRef.current = onBack;
  const lastTriggerRef = useRef(0);

  useEffect(() => {
    const win = window as unknown as { gwmBack?: () => boolean };
    const prevGwmBack = win.gwmBack;
    if (active) {
      win.gwmBack = () => {
        const now = Date.now();
        if (now - lastTriggerRef.current < 450) return true;
        lastTriggerRef.current = now;
        cbRef.current();
        return true;
      };
    } else if (win.gwmBack) {
      delete win.gwmBack;
    }

    if (!active) return () => {
      if (prevGwmBack) win.gwmBack = prevGwmBack;
    };

    let trace: SwipeTrace | null = null;

    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1 || document.hidden) { trace = null; return; }
      if (document.querySelector('dialog[open]')) { trace = null; return; }
      const target = e.target as HTMLElement | null;
      if (target && target.closest(EXCLUDE_SELECTOR)) { trace = null; return; }
      const t = e.touches[0];
      trace = { startX: t.clientX, startY: t.clientY, endX: t.clientX, endY: t.clientY, durationMs: 0, active: true, _t0: performance.now() } as SwipeTrace & { _t0: number };
    };

    const move = (e: TouchEvent) => {
      if (!trace || !trace.active || e.touches.length !== 1) return;
      trace.endX = e.touches[0].clientX;
      trace.endY = e.touches[0].clientY;
      trace.durationMs = performance.now() - (trace as SwipeTrace & { _t0: number })._t0;
    };

    const end = (e: TouchEvent) => {
      if (!trace) return;
      if (trace.active && e.changedTouches && e.changedTouches.length) {
        const t = e.changedTouches[0];
        trace.endX = t.clientX;
        trace.endY = t.clientY;
        trace.durationMs = performance.now() - (trace as SwipeTrace & { _t0: number })._t0;
      }
      const snapshot = trace;
      trace = null;
      if (e.type === 'touchcancel') return;
      if (!isGwmSwipeBackGesture(snapshot, window.innerWidth)) return;
      const now = Date.now();
      if (now - lastTriggerRef.current < 450) return;
      lastTriggerRef.current = now;
      cbRef.current();
    };

    const nativeEdge = (ev: Event) => {
      const data = (ev as CustomEvent<{ edgePhase?: string }>).detail ?? (ev as unknown as { edgePhase?: string });
      if (data?.edgePhase !== 'committed') return;
      const now = Date.now();
      if (now - lastTriggerRef.current < 450) return;
      lastTriggerRef.current = now;
      cbRef.current();
    };

    document.addEventListener('touchstart', start, { passive: true });
    document.addEventListener('touchmove', move, { passive: true });
    document.addEventListener('touchend', end, { passive: true });
    document.addEventListener('touchcancel', end, { passive: true });
    window.addEventListener('leapmore:edgeback', nativeEdge);

    return () => {
      document.removeEventListener('touchstart', start);
      document.removeEventListener('touchmove', move);
      document.removeEventListener('touchend', end);
      document.removeEventListener('touchcancel', end);
      window.removeEventListener('leapmore:edgeback', nativeEdge);
      if (prevGwmBack) win.gwmBack = prevGwmBack;
      else delete win.gwmBack;
    };
  }, [active]);
}
