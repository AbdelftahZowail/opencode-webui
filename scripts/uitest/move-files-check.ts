#!/usr/bin/env bun
/**
 * Focused filesystem/tar/git helpers checks for the work-move feature:
 * extraction sizes, UTF-8 archive names, git -z name handling, source changes
 * during archiving, and exclusive cleanup.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractTarSafely, walkDirectoryForArchive, writeTarFile } from "../../server/machines/moveFiles";

const SCRATCH = mkdtempSync(join(tmpdir(), "webui-move-files-check-"));
let passed = 0;
let failed = 0;
const only = (() => {
  const m = process.argv.find((a) => a.startsWith("--only="));
  return m ? new Set(m.slice("--only=".length).split(",")) : null;
})();

function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function shouldRun(tag: string): boolean {
  return !only || only.has(tag);
}

async function point1(): Promise<void> {
  if (!shouldRun("1")) return;
  const root = join(SCRATCH, "p1");
  const src = join(root, "src");
  const dst = join(root, "dst");
  mkdirSync(src, { recursive: true });
  mkdirSync(dst, { recursive: true });
  const sizes = [0, 511, 512, 513, 64 * 1024, 64 * 1024 + 1, 3 * 1024 * 1024];
  const fixtures: Array<{ name: string; data: Buffer }> = [];
  for (const size of sizes) {
    const data = Buffer.alloc(size);
    for (let i = 0; i < size; i++) data[i] = (i * 37 + size) & 0xff;
    const name = `f-${size}.bin`;
    writeFileSync(join(src, name), data);
    fixtures.push({ name, data });
  }
  const walked = walkDirectoryForArchive({ root: src, includeEnv: true });
  const tar = join(root, "all.tar");
  await writeTarFile(tar, walked.entries);
  let err = "";
  try {
    await extractTarSafely(tar, dst);
  } catch (e) {
    err = e instanceof Error ? e.message : String(e);
  }
  const mismatches: string[] = [];
  for (const f of fixtures) {
    try {
      const got = readFileSync(join(dst, f.name));
      if (!got.equals(f.data)) mismatches.push(`${f.name}: content differs`);
    } catch (e) {
      mismatches.push(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  check(
    "1. tar extract round-trips 0/511/512/513/64K/64K+1/3MB byte-for-byte",
    err === "" && mismatches.length === 0,
    err ? `error=${err}` : mismatches.join("; "),
  );
}

try {
  await point1();
} catch (err) {
  failed++;
  console.log(`FAIL setup/fatal — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  rmSync(SCRATCH, { recursive: true, force: true });
}
console.log(`move-files-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
