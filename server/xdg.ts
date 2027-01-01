/**
 * XDG base-directory resolution for server code.
 *
 * Empty or relative XDG_* values are treated as unset (the XDG Base Directory
 * spec requires an absolute path); writing "opencode/plugins/..." relative to
 * the cwd is never intended. The embedded engine plugin sources carry the same
 * rule inline because they run outside the server module graph.
 */

import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Accept a non-empty absolute path; otherwise use the fallback. */
export function xdgPath(value: string | undefined, fallback: string): string {
  return typeof value === "string" && value.length > 0 && isAbsolute(value) ? value : fallback;
}

export function xdgConfigHome(): string {
  return xdgPath(process.env.XDG_CONFIG_HOME, join(homedir(), ".config"));
}

export function xdgStateHome(fallback?: string): string {
  return xdgPath(process.env.XDG_STATE_HOME, fallback ?? join(homedir(), ".local", "state"));
}

export function xdgDataHome(): string {
  return xdgPath(process.env.XDG_DATA_HOME, join(homedir(), ".local", "share"));
}
