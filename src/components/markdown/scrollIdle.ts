/**
 * Per-pane scroll-activity gate for deferred rendering and idle prefetch.
 *
 * Each Conversation transcript pane owns one `ScrollActivity` (provided to
 * row renderers through `ScrollActivityContext`) and resets it on unmount.
 * The viewport reports scroll/touch activity to its own pane; heavy work
 * (first Mermaid render, first syntax highlight, measuring rows ahead) waits
 * until that pane's scroll position has been quiet for `quietMs`. Native
 * `scrollend` also fires for programmatic writes, so it is not used as an end
 * signal.
 */
import { createContext, useContext } from "react";

export interface ScrollActivity {
  setTouchActive(active: boolean): void;
  noteScrollActivity(top?: number): void;
  /** Cancel pending waiters and clear all activity (pane unmount). */
  reset(): void;
  /** -1 scrolling up (toward older rows), 1 scrolling down (toward tail). */
  scrollDirection(): number;
  isScrollIdle(quietMs?: number): boolean;
  whenScrollIdle(fn: () => void, quietMs?: number): () => void;
}

interface Waiter {
  fn: () => void;
  quietMs: number;
  cancelled: boolean;
  timer: number;
}

export function createScrollActivity(): ScrollActivity {
  let lastScrollAt = -Infinity;
  let lastDirection = 0;
  let lastTop = 0;
  let touchActive = false;
  const waiters = new Set<Waiter>();

  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  const setTouchActive = (active: boolean): void => {
    touchActive = active;
    if (active) lastScrollAt = now();
  };

  const noteScrollActivity = (top?: number): void => {
    lastScrollAt = now();
    if (typeof top === "number") {
      const delta = top - lastTop;
      if (Math.abs(delta) > 0.5) lastDirection = delta < 0 ? -1 : 1;
      lastTop = top;
    }
  };

  const reset = (): void => {
    lastScrollAt = -Infinity;
    lastDirection = 0;
    lastTop = 0;
    touchActive = false;
    for (const waiter of waiters) {
      waiter.cancelled = true;
      window.clearTimeout(waiter.timer);
    }
    waiters.clear();
  };

  const scrollDirection = (): number => lastDirection;

  const isScrollIdle = (quietMs = 120): boolean => {
    if (touchActive) return false;
    return now() - lastScrollAt >= quietMs;
  };

  function tick(waiter: Waiter): void {
    if (waiter.cancelled) return;
    const left = waiter.quietMs - (now() - lastScrollAt);
    if (!touchActive && left <= 0) {
      waiter.cancelled = true;
      waiters.delete(waiter);
      waiter.fn();
      return;
    }
    const delay = touchActive ? 30 : Math.max(16, Math.min(120, left));
    waiter.timer = window.setTimeout(() => tick(waiter), delay);
  }

  const whenScrollIdle = (fn: () => void, quietMs = 120): (() => void) => {
    const waiter: Waiter = { fn, quietMs, cancelled: false, timer: 0 };
    waiters.add(waiter);
    const left = quietMs - (now() - lastScrollAt);
    const delay = touchActive ? 30 : left <= 0 ? 0 : Math.min(120, left);
    // Always async: already-idle work runs on the next macrotask, never inside
    // the caller's effect/event handler.
    waiter.timer = window.setTimeout(() => tick(waiter), delay);
    return () => {
      waiter.cancelled = true;
      waiters.delete(waiter);
      window.clearTimeout(waiter.timer);
    };
  };

  return { setTouchActive, noteScrollActivity, reset, scrollDirection, isScrollIdle, whenScrollIdle };
}

/** Per-pane instance; components outside a transcript use this fallback. */
const fallbackActivity = createScrollActivity();
export const ScrollActivityContext = createContext<ScrollActivity | null>(null);

export function useScrollActivity(): ScrollActivity {
  return useContext(ScrollActivityContext) ?? fallbackActivity;
}

// A tiny registry so a row renderer (Mermaid/CodeBlock) that changed its own
// height synchronously before paint can ask the transcript to re-measure that
// row immediately (compensating scrollTop before the next frame is sampled).
// A Set because split view can host more than one transcript pane.
type RowMeasurer = (el: Element) => void;
const rowMeasurers = new Set<RowMeasurer>();

export function addRowMeasurer(fn: RowMeasurer): () => void {
  rowMeasurers.add(fn);
  return () => {
    rowMeasurers.delete(fn);
  };
}

export function remeasureRow(el: Element | null): void {
  if (!el) return;
  for (const fn of rowMeasurers) fn(el);
}
