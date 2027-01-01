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

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type EmbeddedShipped = Record<string, Record<string, string>>;

const SHIPPED_PREFIX = "opencode-webui-shipped-";
const UNPACK_MARKER = ".opencode-webui-unpack.json";
const UNPACK_MARKER_CONTENT = JSON.stringify({ managed: true, managedBy: "opencode-webui" }) + "\n";
let materialized: string | null | undefined;

/** True only when dir carries our regular marker file. */
function unpackDirIsOurs(dir: string): boolean {
  try {
    const marker = join(dir, UNPACK_MARKER);
    const st = lstatSync(marker);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const parsed = JSON.parse(readFileSync(marker, "utf8")) as { managed?: unknown; managedBy?: unknown };
    return parsed?.managed === true && parsed.managedBy === "opencode-webui";
  } catch {
    return false;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && (err as NodeJS.ErrnoException).code === "EPERM");
  }
}

/**
 * Remove leftover unpack dirs from earlier crashed processes: only our prefix,
 * only directories owned by this user, and only when the pid is dead.
 */
function sweepStaleShippedDirs(): void {
  let names: string[];
  try {
    names = readdirSync(tmpdir());
  } catch {
    return;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  for (const name of names) {
    if (!name.startsWith(SHIPPED_PREFIX)) continue;
    const match = new RegExp("^" + SHIPPED_PREFIX + "(\\d+)-").exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (pidAlive(pid)) continue;
    const full = join(tmpdir(), name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    if (uid !== null && typeof st.uid === "number" && st.uid !== uid) continue;
    if (!unpackDirIsOurs(full)) continue;
    try {
      rmSync(full, { recursive: true, force: true });
    } catch {
      /* best effort cleanup of dead leftovers */
    }
  }
}

export function embeddedShippedExtensionsDir(): string | null {
  if (materialized !== undefined) return materialized;
  const map = (globalThis as { __opencodeWebuiShipped?: EmbeddedShipped }).__opencodeWebuiShipped;
  if (!map || typeof map !== "object" || Object.keys(map).length === 0) {
    materialized = null;
    return null;
  }
  let dir: string | null = null;
  try {
    sweepStaleShippedDirs();
    dir = mkdtempSync(join(tmpdir(), SHIPPED_PREFIX + process.pid + "-"));
    writeFileSync(join(dir, UNPACK_MARKER), UNPACK_MARKER_CONTENT);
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
    process.once("exit", () => {
      try {
        rmSync(created, { recursive: true, force: true });
      } catch {
        /* best effort on shutdown */
      }
    });
    return created;
  } catch (err) {
    console.error(
      "[webui] could not unpack embedded shipped extensions: " +
        (err instanceof Error ? err.message : String(err)),
    );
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
