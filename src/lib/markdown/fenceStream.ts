/**
 * Whether the fenced block currently rendering has seen its closing fence in
 * the raw source. A streaming fence is incomplete by definition; renderers
 * that parse their whole source (mermaid) must not treat an intermediate
 * prefix as a malformed document.
 */
import { createContext, useContext } from "react";

export const FenceClosedContext = createContext(true);

export function useFenceClosed(): boolean {
  return useContext(FenceClosedContext);
}
