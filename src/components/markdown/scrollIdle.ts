/**
 * Scroll-activity gate for deferred rendering and idle prefetch.
 *
 * The Conversation viewport calls `noteScrollActivity()` on every scroll event.
 * Heavy work (first Mermaid render, first syntax highlight, chunk loading,
 * measuring rows ahead) waits until the scroll position has been quiet for
 * `quietMs` (long enough for momentum and compensating scroll writes to settle
 * — native `scrollend` also fires for programmatic writes, so it is not used
 * as an end signal). `whenScrollIdle(fn)` runs on a macrotask and returns a
 * cancel function.
 */

let lastScrollAt = -Infinity;
let lastDirection = 0;
let lastTop = 0;
let touchActive = false;

interface Waiter {
  fn: () => void;
  quietMs: number;
  cancelled: boolean;
  timer: number;
}

const waiters = new Set<Waiter>();

export function setTouchActive(active: boolean): void {
  touchActive = active;
  if (active) lastScrollAt = typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function noteScrollActivity(top?: number): void {
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  lastScrollAt = now;
  if (typeof top === "number") {
    const delta = top - lastTop;
    if (Math.abs(delta) > 0.5) lastDirection = delta < 0 ? -1 : 1;
    lastTop = top;
  }
}

export function resetScrollActivity(): void {
  lastScrollAt = -Infinity;
  lastDirection = 0;
  lastTop = 0;
  touchActive = false;
}

/** -1 scrolling up (toward older rows), 1 scrolling down (toward the tail). */
export function scrollDirection(): number {
  return lastDirection;
}

export function isScrollIdle(quietMs = 120): boolean {
  if (touchActive) return false;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  return now - lastScrollAt >= quietMs;
}

function tick(waiter: Waiter): void {
  if (waiter.cancelled) return;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const left = waiter.quietMs - (now - lastScrollAt);
  if (!touchActive && left <= 0) {
    waiter.cancelled = true;
    waiters.delete(waiter);
    waiter.fn();
    return;
  }
  const delay = touchActive ? 30 : Math.max(16, Math.min(120, left));
  waiter.timer = window.setTimeout(() => tick(waiter), delay);
}

export function whenScrollIdle(fn: () => void, quietMs = 120): () => void {
  const waiter: Waiter = { fn, quietMs, cancelled: false, timer: 0 };
  waiters.add(waiter);
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const left = quietMs - (now - lastScrollAt);
  const delay = touchActive ? 30 : left <= 0 ? 0 : Math.min(120, left);
  // Always async: already-idle work runs on the next macrotask, never inside
  // the caller's effect/event handler.
  waiter.timer = window.setTimeout(() => tick(waiter), delay);
  return () => {
    waiter.cancelled = true;
    waiters.delete(waiter);
    window.clearTimeout(waiter.timer);
  };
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
