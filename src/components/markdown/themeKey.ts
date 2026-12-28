import { activeScheme, getTheme, subscribeTheme } from "../../theme/themes";

/** Stable cache signature for rendered artifacts that depend on the theme. */
export function themeSignature(): string {
  try {
    return `${getTheme().id}:${activeScheme()}`;
  } catch {
    return "default";
  }
}

export function subscribeThemeSignature(fn: () => void): () => void {
  return subscribeTheme(fn);
}
