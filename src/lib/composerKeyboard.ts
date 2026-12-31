/**
 * Keyboard-vs-soft-keyboard Enter routing for the composer.
 *
 * Rule: a coarse pointer with no fine pointer is a touch device whose on-screen
 * keyboard Enter should insert a newline (enterkeyhint="enter"). A real
 * hardware keyboard is only inferred from keys soft keyboards never send
 * (arrows, Tab, Escape, or a modifier held); iOS Safari soft keyboards send a
 * real `code: "Enter"`, so a bare Enter is never proof and never latches.
 * Once hardware proof is seen, Enter sends again as on desktop.
 * Ctrl/Cmd+Enter always sends/queues.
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

const HARDWARE_PROOF_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab", "Escape"]);

export function isHardwareKeyEvent(e: {
  key?: string;
  keyCode?: number;
  code?: string;
  isComposing?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (e.isComposing || e.keyCode === 229) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return true;
  return !!e.key && HARDWARE_PROOF_KEYS.has(e.key);
}
