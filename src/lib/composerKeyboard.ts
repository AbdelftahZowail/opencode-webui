/**
 * Keyboard-vs-soft-keyboard Enter routing for the composer.
 *
 * Rule: a coarse pointer with no fine pointer is a touch device whose on-screen
 * keyboard Enter should insert a newline (enterkeyhint="enter"). An attached
 * physical keyboard reveals itself through keydown events carrying a real
 * event.code (soft keyboards on Android report keyCode 229 or an empty code);
 * once seen, Enter sends again as on desktop. Ctrl/Cmd+Enter always sends/queues.
 */
export function isSoftKeyboardDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return (
      window.matchMedia("(pointer: coarse)").matches &&
      !window.matchMedia("(pointer: fine)").matches &&
      !window.matchMedia("(any-pointer: fine)").matches
    );
  } catch {
    return false;
  }
}

export function isHardwareKeyEvent(e: { keyCode?: number; code?: string }): boolean {
  if (e.keyCode === 229) return false;
  return !!e.code && e.code !== "Unidentified";
}
