/**
 * Shipped extension folders inside a compiled binary.
 *
 * From a repo checkout or npm package the app's `webui-extensions/` folder is
 * real disk next to `server/`. A `bun build --compile` executable has no app
 * directory, so scripts/embed-dist.ts embeds every shipped folder file and
 * scripts/embed-shim.ts publishes the map on globalThis before the server
 * boots. On first lookup this module materializes those embedded bytes into a
 * private temp directory; discovery, the proxy-stratum loader and the browser
 * bundle endpoint then work through the same filesystem paths as a checkout.
 *
 * Outside a compiled binary the global is absent and every caller keeps using
 * the real folder unchanged.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type EmbeddedShipped = Record<string, Record<string, string>>;

let materialized: string | null | undefined;

export function embeddedShippedExtensionsDir(): string | null {
  if (materialized !== undefined) return materialized;
  const map = (globalThis as { __opencodeWebuiShipped?: EmbeddedShipped }).__opencodeWebuiShipped;
  if (!map || typeof map !== "object" || Object.keys(map).length === 0) {
    materialized = null;
    return null;
  }
  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), "opencode-webui-shipped-"));
    for (const folder of Object.keys(map)) {
      const files = map[folder];
      if (!files || typeof files !== "object") continue;
      for (const name of Object.keys(files)) {
        const source = files[name];
        if (!source) continue;
        const dest = join(dir, folder, name);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(source));
      }
    }
    const created = dir;
    materialized = created;
    const cleanup = () => {
      try {
        rmSync(created, { recursive: true, force: true });
      } catch {
        /* best effort on shutdown */
      }
    };
    process.once("exit", cleanup);
    process.once("SIGTERM", () => {
      cleanup();
      process.exit(0);
    });
    process.once("SIGINT", () => {
      cleanup();
      process.exit(0);
    });
    return created;
  } catch {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    materialized = null;
    return null;
  }
}
