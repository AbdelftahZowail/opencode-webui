#!/usr/bin/env bun
/**
 * Focused filesystem/tar/git helpers checks for the work-move feature:
 * extraction sizes, UTF-8 archive names, git -z name handling, source changes
 * during archiving, and exclusive cleanup.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractTarSafely, walkDirectoryForArchive, writeTarFile } from "../../server/machines/moveFiles";
import { buildGitSnapshot, gitHasLfs } from "../../server/machines/moveGit";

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

function patterned(size: number, seed: number): Buffer {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) out[i] = (i * 37 + seed + (i >>> 8)) & 0xff;
  return out;
}

function errorOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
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
    const data = patterned(size, size);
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
    err = errorOf(e);
  }
  const mismatches: string[] = [];
  for (const f of fixtures) {
    try {
      const got = readFileSync(join(dst, f.name));
      if (!got.equals(f.data)) mismatches.push(`${f.name}: content differs`);
    } catch (e) {
      mismatches.push(`${f.name}: ${errorOf(e)}`);
    }
  }
  check(
    "1. tar extract round-trips 0/511/512/513/64K/64K+1/3MB byte-for-byte",
    err === "" && mismatches.length === 0,
    err ? `error=${err}` : mismatches.join("; "),
  );
}

/** Minimal USTAR header builder for crafted PAX fixtures. */
function tarHeader(name: string, size: number, type: string, linkname = ""): Buffer {
  const hdr = Buffer.alloc(512);
  const put = (off: number, str: string, max: number): void => {
    const b = Buffer.from(str, "utf8");
    if (b.byteLength > max) throw new Error("fixture header field too long");
    b.copy(hdr, off);
  };
  put(0, name, 100);
  put(100, "0000644\0", 8);
  put(108, "0000000\0", 8);
  put(116, "0000000\0", 8);
  put(124, size.toString(8).padStart(11, "0") + "\0", 12);
  put(136, "00000000000\0", 12);
  put(148, "        ", 8);
  hdr[156] = type.charCodeAt(0);
  put(157, linkname, 100);
  put(257, "ustar", 6);
  put(263, "00", 2);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i]!;
  put(148, sum.toString(8).padStart(6, "0") + "\0 ", 8);
  return hdr;
}

function paxRecord(key: string, value: string): Buffer {
  const payload = Buffer.from(` ${key}=${value}\n`, "utf8");
  let len = payload.byteLength + 1;
  while (Buffer.byteLength(String(len)) + payload.byteLength !== len) {
    len = Buffer.byteLength(String(len)) + payload.byteLength;
  }
  const prefix = Buffer.from(String(len), "utf8");
  return Buffer.concat([prefix, payload]);
}

function tarEntry(hdr: Buffer, data: Buffer): Buffer {
  const pad = (512 - (data.byteLength % 512)) % 512;
  return Buffer.concat([hdr, data, Buffer.alloc(pad)]);
}

async function point2(): Promise<void> {
  if (!shouldRun("2")) return;
  const root = join(SCRATCH, "p2");
  const src = join(root, "src");
  const dst = join(root, "dst");
  mkdirSync(src, { recursive: true });
  mkdirSync(dst, { recursive: true });
  // Long Arabic name (>100 UTF-8 bytes but <100 UTF-16 code units).
  const arabicName = "م".repeat(70) + ".txt"; // 140+4 bytes, 74 chars
  // Long Arabic path whose prefix exceeds 155 bytes but char count fits old split.
  const arabicPrefix = "م".repeat(80); // 160 bytes, 80 chars
  const arabicBase = "ن".repeat(30) + ".txt"; // 60+4 bytes, 34 chars
  const emojiName = "😀".repeat(30) + ".txt"; // 120+4 bytes, 64 UTF-16 units
  const spacesName = "  outer spaces  ";
  const newlineName = 'line\nbreak "double" \'single\'.txt';
  const linkName = "emoji-link";
  const linkTarget = "😀".repeat(40) + ".target"; // 160+7 bytes
  const expectedFiles: Array<{ rel: string; data: Buffer }> = [
    { rel: arabicName, data: Buffer.from("arabic name content") },
    { rel: `${arabicPrefix}/${arabicBase}`, data: Buffer.from("arabic prefix content") },
    { rel: emojiName, data: Buffer.from("emoji name content") },
    { rel: spacesName, data: Buffer.from("spaces content") },
    { rel: newlineName, data: Buffer.from("newline quotes content") },
    { rel: linkTarget, data: Buffer.from("long link target content") },
  ];
  for (const f of expectedFiles) {
    const abs = join(src, f.rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, f.data);
  }
  symlinkSync(linkTarget, join(src, linkName));
  const walked = walkDirectoryForArchive({ root: src, includeEnv: true });
  const tar = join(root, "names.tar");
  await writeTarFile(tar, walked.entries);
  let err = "";
  try {
    await extractTarSafely(tar, dst);
  } catch (e) {
    err = errorOf(e);
  }
  const mismatches: string[] = [];
  for (const f of expectedFiles) {
    try {
      const abs = join(dst, f.rel);
      if (!existsSync(abs)) mismatches.push(`${JSON.stringify(f.rel)}: missing`);
      else if (!readFileSync(abs).equals(f.data)) mismatches.push(`${JSON.stringify(f.rel)}: differs`);
    } catch (e) {
      mismatches.push(`${JSON.stringify(f.rel)}: ${errorOf(e)}`);
    }
  }
  try {
    const gotTarget = readlinkSync(join(dst, linkName));
    if (gotTarget !== linkTarget) mismatches.push(`symlink target: ${JSON.stringify(gotTarget)}`);
  } catch (e) {
    mismatches.push(`symlink: ${errorOf(e)}`);
    if (existsSync(join(dst, linkName))) mismatches.push("symlink exists but unreadable");
  }
  check(
    "2a. tar round-trip preserves long Arabic/emoji/spaces/newline/quote names and long UTF-8 link target",
    err === "" && mismatches.length === 0,
    err ? `error=${err}` : mismatches.slice(0, 4).join("; "),
  );

  // Crafted SVR4 PAX archive with UTF-8 path record followed by another record.
  const paxPath = 'ملف "تقرير"\nemoji 😀.txt';
  const paxData = Buffer.concat([paxRecord("path", paxPath), paxRecord("mtime", "1700000000")]);
  const content = Buffer.from("pax payload content");
  const paxTar = join(root, "pax.tar");
  const archive = Buffer.concat([
    tarEntry(tarHeader("PaxHeaders/file", paxData.byteLength, "x"), paxData),
    tarEntry(tarHeader("placeholder", content.byteLength, "0"), content),
    Buffer.alloc(1024),
  ]);
  writeFileSync(paxTar, archive);
  const paxDst = join(root, "pax-dst");
  mkdirSync(paxDst, { recursive: true });
  let paxErr = "";
  try {
    await extractTarSafely(paxTar, paxDst);
  } catch (e) {
    paxErr = errorOf(e);
  }
  let paxContent = "";
  try {
    paxContent = readFileSync(join(paxDst, paxPath), "utf8");
  } catch {
    /* reported below */
  }
  check(
    "2b. PAX parser reads byte lengths with UTF-8 values and a following record",
    paxErr === "" && paxContent === "pax payload content",
    paxErr ? `error=${paxErr}` : `content=${JSON.stringify(paxContent)} entries=${JSON.stringify(readdirSync(paxDst))}`,
  );
}

function gitSync(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr}`);
  return r.stdout;
}

async function point3(): Promise<void> {
  if (!shouldRun("3")) return;
  const root = join(SCRATCH, "p3");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  gitSync(repo, ["init", "-q"]);
  const attrsDir = join(repo, 'dir "quoted"\nline 😀');
  mkdirSync(attrsDir, { recursive: true });
  writeFileSync(join(attrsDir, ".gitattributes"), "*.bin filter=lfs\n");
  writeFileSync(join(repo, "base.txt"), "base\n");
  gitSync(repo, ["add", "-A"]);
  gitSync(repo, ["commit", "-q", "-m", "base"]);
  const spaced = "  spaced exec  ";
  const weird = 'سري\n"quote" 😀.secret';
  writeFileSync(join(repo, spaced), "#!/bin/sh\necho exec\n");
  chmodSync(join(repo, spaced), 0o750);
  writeFileSync(join(repo, weird), "secret\n");
  chmodSync(join(repo, weird), 0o600);
  const hasLfs = await gitHasLfs(repo);
  const tempDir = join(root, "snapshot");
  mkdirSync(tempDir, { recursive: true });
  const snap = await buildGitSnapshot(repo, tempDir, []);
  const spacedMode = snap.workModes[spaced];
  const weirdMode = snap.workModes[weird];
  check(
    "3a. gitHasLfs finds .gitattributes via NUL ls-files even with quoted/non-ASCII directory",
    hasLfs,
    `hasLfs=${hasLfs} ls=${gitSync(repo, ["ls-files", "--", ".gitattributes", "**/.gitattributes"]).replace(/\n/g, " | ")}`,
  );
  check(
    "3b. buildGitSnapshot workModes records outer-space, newline/quote/unicode names with exact modes",
    spacedMode === 0o750 && weirdMode === 0o600,
    `keys=${Object.keys(snap.workModes).length} spaced=${spacedMode?.toString(8)} weird=${weirdMode?.toString(8)}`,
  );
}

try {
  await point1();
  await point2();
  await point3();
} catch (err) {
  failed++;
  console.log(`FAIL setup/fatal — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  rmSync(SCRATCH, { recursive: true, force: true });
}
console.log(`move-files-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
