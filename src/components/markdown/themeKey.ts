/**
 * Stable cache signature for rendered artifacts that depend on the theme.
 *
 * Reads the active tokens from the single `#oc-theme` style element instead of
 * importing the theme module (which bootstraps `document` at module scope and
 * must stay out of non-browser import graphs such as the extension battery).
 */

function fnv1a(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

export function themeSignature(): string {
  if (typeof document === "undefined") return "ssr";
  const style = document.getElementById("oc-theme");
  const css = style?.textContent ?? "";
  return `${document.documentElement.classList.contains("dark") ? "dark" : "light"}:${css.length}:${fnv1a(css)}`;
}

export function subscribeThemeSignature(fn: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  let seen = themeSignature();
  let queued = false;
  const check = () => {
    const next = themeSignature();
    if (next === seen) return;
    seen = next;
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      fn();
    });
  };
  const headObserver = new MutationObserver(check);
  const rootObserver = new MutationObserver(check);
  const head = document.head ?? document.documentElement;
  if (head) headObserver.observe(head, { childList: true, subtree: true, characterData: true });
  if (document.documentElement) {
    rootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  }
  return () => {
    headObserver.disconnect();
    rootObserver.disconnect();
  };
}
