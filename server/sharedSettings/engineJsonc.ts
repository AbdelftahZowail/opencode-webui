/** JSONC read/edit verification via jsonc-parser, with backups and checked atomic rename. */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { applyEdits, modify, parse, parseTree, type JSONPath, type Node, type ParseError } from "jsonc-parser";
import { deepEqual, isObj, type EngineChange } from "./engineItems";

const BOM = "\uFEFF";
export function configConflict(dir: string): string | null {
  const jsonc = join(dir, "opencode.jsonc"), json = join(dir, "opencode.json");
  if (existsSync(jsonc) && existsSync(json)) {
    return "both opencode.json and opencode.jsonc exist — opencode.jsonc counts here; remove one";
  }
  return null;
}
export function configFile(dir: string): string {
  const jsonc = join(dir, "opencode.jsonc"), json = join(dir, "opencode.json");
  return existsSync(jsonc) ? jsonc : existsSync(json) ? json : jsonc;
}
function bodyText(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}
function duplicateKey(root: Node | undefined): string | null {
  if (!root) return null;
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "object") {
      const seen = new Set<string>();
      for (const child of node.children ?? []) {
        if (child.type !== "property") continue;
        const keyNode = child.children?.[0];
        const key = typeof keyNode?.value === "string" ? keyNode.value : "";
        if (key) {
          if (seen.has(key)) return key;
          seen.add(key);
        }
        const val = child.children?.[1];
        if (val) stack.push(val);
      }
    } else if (node.type === "array") {
      for (const child of node.children ?? []) stack.push(child);
    }
  }
  return null;
}
export function parseConfig(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const body = bodyText(text);
  const errors: ParseError[] = [];
  const value = parse(body, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isObj(value)) return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" };
  const dup = duplicateKey(parseTree(body, [], { allowTrailingComma: true }));
  if (dup) return { ok: false, error: `opencode config has a duplicate key "${dup}" — not changed` };
  return { ok: true, value };
}
function getPath(value: unknown, path: JSONPath): unknown {
  let cur: unknown = value;
  for (const seg of path) {
    if (typeof seg === "number") { if (!Array.isArray(cur)) return undefined; cur = cur[seg]; }
    else { if (!isObj(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return undefined; cur = cur[seg]; }
  }
  return cur;
}
function diffPaths(a: unknown, b: unknown, base: JSONPath = []): JSONPath[] {
  if (deepEqual(a, b)) return [];
  if (isObj(a) && isObj(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => diffPaths(a[k], b[k], [...base, k]));
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const out: JSONPath[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) out.push(...diffPaths(a[i], b[i], [...base, i]));
    return out;
  }
  return [base];
}
function relatedPath(a: JSONPath, b: JSONPath): boolean {
  const min = Math.min(a.length, b.length);
  for (let i = 0; i < min; i++) if (a[i] !== b[i]) return false;
  return true;
}
/** modify + applyEdits, then re-parse and verify ONLY the intended paths changed (BOM/CRLF kept). */
export function modifyConfig(text: string, before: Record<string, unknown>, changes: EngineChange[]):
  { ok: true; next: string } | { ok: false; error: string } {
  const bom = text.startsWith(BOM) ? BOM : "";
  const body = bodyText(text);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  let next = body;
  try {
    for (const change of changes) {
      const edits = modify(next, change.path, change.value, {
        formattingOptions: { tabSize: 2, insertSpaces: true, eol },
        getInsertionIndex: () => 0,
        ...(change.insert ? { isArrayInsertion: true } : {}),
      });
      next = applyEdits(next, edits);
    }
  } catch {
    return { ok: false, error: "could not change opencode config safely — doing nothing" };
  }
  if (next === body) return { ok: true, next: text };
  const parsed = parseConfig(next);
  if (!parsed.ok) return { ok: false, error: `refusing write: ${parsed.error}` };
  for (const d of diffPaths(before, parsed.value)) {
    if (!changes.some((c) => relatedPath(d, c.path))) {
      return { ok: false, error: "refusing write: other values would change — doing nothing" };
    }
  }
  for (const change of changes) {
    if (!deepEqual(getPath(parsed.value, change.path), change.value)) {
      return { ok: false, error: "refusing write: intended value did not apply — doing nothing" };
    }
  }
  if (eol === "\r\n" && /(?<!\r)\n/.test(next)) return { ok: false, error: "refusing write: line endings would change — doing nothing" };
  return { ok: true, next: bom + next };
}
function backupConfig(file: string, text: string): void {
  try {
    const base = basename(file);
    writeFileSync(`${file}.bak.shared-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`, text, { mode: 0o600 });
    const ours = readdirSync(dirname(file)).filter((n) => n.startsWith(`${base}.bak.shared-`)).sort();
    while (ours.length > 5) { const drop = ours.shift(); if (drop) unlinkSync(join(dirname(file), drop)); }
  } catch { /* best effort */ }
}
/** Backup, temp, compare mtime+content directly before rename, then rename (symlink target and mode kept). */
export function writeAtomicChecked(file: string, prevText: string | null, beforeMtime: number | null, next: string): void {
  let target = file;
  let link = false;
  try { link = lstatSync(file).isSymbolicLink(); } catch { /* missing file */ }
  if (link) {
    try {
      target = realpathSync(file);
    } catch {
      throw new Error("your config file is a link to a file that is missing, nothing was changed");
    }
  }
  let mode: number | null = null;
  try { mode = statSync(target).mode & 0o777; } catch { /* new file */ }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(tmp, next, { mode: mode ?? 0o600 });
  if (mode !== null) {
    try { chmodSync(tmp, mode); } catch { /* best effort */ }
  }
  const unchanged = (): void => {
    let isLink = false;
    try { isLink = lstatSync(file).isSymbolicLink(); } catch { /* missing */ }
    if (target !== file) {
      if (!isLink || realpathSync(file) !== target) throw new Error("changed on disk");
    } else if (isLink) {
      throw new Error("changed on disk");
    }
    const exists = existsSync(file);
    if ((prevText === null) !== !exists) throw new Error("changed on disk");
    if (exists) {
      const st = statSync(file);
      if (beforeMtime === null || st.mtimeMs !== beforeMtime) throw new Error("changed on disk");
      if (readFileSync(file, "utf8") !== prevText) throw new Error("changed on disk");
    }
  };
  try {
    unchanged();
    if (prevText !== null) backupConfig(file, prevText);
    unchanged();
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}
