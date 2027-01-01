/**
 * Package version for the running proxy. Reads the repo/npm package.json next
 * to `server/`, or the embedded copy in a compiled binary (scripts/embed-shim.ts
 * publishes its path on globalThis).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function packageVersion(): string {
  try {
    const embedded = (globalThis as { __opencodeWebuiPackageJson?: string }).__opencodeWebuiPackageJson;
    const path =
      typeof embedded === "string" && embedded.length > 0
        ? embedded
        : fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
