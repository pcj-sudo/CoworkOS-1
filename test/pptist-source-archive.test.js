import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, utimes, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { list as listTar } from "tar";
import { archiveSource, sourceFingerprint, sourceBuildRequired } from "../scripts/build-pptist.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pptist-archive-test-"));
  t.after(() => rm(root, { recursive: true, force: true })); // exact mkdtemp-owned directory
  const source = join(root, "source");
  await mkdir(source);
  return { root, source };
}
const digest = (data) => createHash("sha256").update(data).digest("hex");

// Inspect actual on-disk tar headers, including PAX records hidden by normal listings.
function headers(gzip) {
  const bytes = gunzipSync(gzip),
    result = [];
  for (let offset = 0; offset < bytes.length;) {
    const block = bytes.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const text = (start, end) => block.subarray(start, end).toString().replace(/\0.*$/s, "");
    const octal = (start, end) => parseInt(text(start, end).trim() || "0", 8);
    const size = octal(124, 136);
    result.push({
      uid: octal(108, 116),
      gid: octal(116, 124),
      mode: octal(100, 108),
      mtime: octal(136, 148),
      uname: text(265, 297),
      gname: text(297, 329),
      type: text(156, 157),
      payload: bytes.subarray(offset + 512, offset + 512 + size).toString()
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return result;
}

test("PPTist source archive is private, complete and reproducible across host metadata", async (t) => {
  const { root, source } = await fixture(t);
  const longName = `nested/${"long-directory-".repeat(10)}/源码.txt`;
  const expected = new Map([
    ["LICENSE", Buffer.from("AGPL-3.0 license fixture\n")],
    ["package.json", Buffer.from('{"scripts":{"build":"vite build"}}\n')],
    ["package-lock.json", Buffer.from('{"lockfileVersion":3}\n')],
    [".gitignore", Buffer.from("node_modules\n")],
    ["src/main.ts", Buffer.from("export const value = 42;\n")],
    ["-leading-option.txt", Buffer.from("not a tar option\n")],
    ["@literal.txt", Buffer.from("not an archive import\n")],
    [longName, Buffer.from([0, 1, 255, 10])]
  ]);
  for (const [name, content] of expected) {
    await mkdir(join(source, name, ".."), { recursive: true });
    await writeFile(join(source, name), content);
    await chmod(join(source, name), 0o600);
  }
  for (const name of [
    "._LICENSE",
    "nested/._file",
    ".DS_Store",
    "node_modules/secret",
    "dist/bundle.js",
    ".git/config",
    "cache.tsbuildinfo"
  ]) {
    await mkdir(join(source, name, ".."), { recursive: true });
    await writeFile(join(source, name), "private-metadata-marker");
  }
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/xattr", [
      "-w",
      "com.cowork.archive-test",
      "private-xattr-marker",
      join(source, "LICENSE")
    ]);
  }
  const first = join(root, "first.tar.gz"),
    second = join(root, "second.tar.gz");
  await archiveSource(source, first);
  for (const name of expected.keys()) {
    await chmod(join(source, name), 0o755);
    await utimes(join(source, name), new Date("2024-01-01"), new Date("2025-01-01"));
  }
  await archiveSource(source, second);
  const compressed = await readFile(first);
  assert.equal(digest(compressed), digest(await readFile(second)));
  assert.equal(compressed.readUInt32LE(4), 0, "gzip timestamp is fixed");
  assert.equal(compressed[9], 255, "gzip OS field is portable");
  const archiveHeaders = headers(compressed);
  for (const header of archiveHeaders) {
    assert.equal(header.uid, 0);
    assert.equal(header.gid, 0);
    assert.equal(header.uname, "");
    assert.equal(header.gname, "");
    assert.equal(header.mtime, 0);
    if (header.type !== "x") assert.equal(header.mode, 0o644);
    if (header.type === "x") {
      for (const record of header.payload.trim().split("\n")) {
        assert.match(record, /^\d+ (path|size)=/, "PAX contains only necessary portable fields");
      }
    }
  }
  const actual = new Map();
  await listTar({
    file: first,
    onReadEntry(entry) {
      assert.equal(entry.type, "File");
      assert.ok(!entry.path.startsWith("/") && !entry.path.split("/").includes(".."));
      const chunks = [];
      entry.on("data", (chunk) => chunks.push(chunk));
      entry.on("end", () => actual.set(entry.path.replace(/^\.\//, ""), Buffer.concat(chunks)));
    }
  });
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
  for (const [name, content] of expected) {
    assert.equal(digest(actual.get(name)), digest(content), name);
    assert.deepEqual(await readFile(join(source, name)), content, "source bytes unchanged");
  }
  assert.ok(!gunzipSync(compressed).includes(Buffer.from("private-metadata-marker")));
  assert.ok(!gunzipSync(compressed).includes(Buffer.from("private-xattr-marker")));
});

test("PPTist legacy fingerprint cannot reuse an unsafe source archive", async (t) => {
  const { root, source } = await fixture(t);
  await writeFile(join(source, "LICENSE"), "license");
  const fingerprint = await sourceFingerprint(source);
  assert.match(fingerprint, /^portable-source-v1:[a-f0-9]{64}$/);
  // Legacy markers were bare SHA-256; even an otherwise matching digest is stale.
  await writeFile(join(root, ".source-hash"), fingerprint.split(":")[1]);
  assert.equal(await sourceBuildRequired(source, root), true);
  await writeFile(join(root, ".source-hash"), fingerprint);
  assert.equal(await sourceBuildRequired(source, root), false);
  await writeFile(join(source, "._LICENSE"), "metadata");
  assert.equal(await sourceBuildRequired(source, root), false);
  await writeFile(join(source, "LICENSE"), "changed license");
  assert.equal(await sourceBuildRequired(source, root), true);
});

test("PPTist source archive rejects links rather than leaking outside source", async (t) => {
  const { root, source } = await fixture(t);
  await writeFile(join(root, "outside"), "must not leak");
  await symlink(join(root, "outside"), join(source, "link"));
  await assert.rejects(archiveSource(source, join(root, "unsafe.tar.gz")), /Unsupported PPTist source entry/);
});

test("PPTist source archive rejects ambiguous path separators", async (t) => {
  if (process.platform === "win32") return t.skip("Windows cannot create a literal backslash filename");
  const { root, source } = await fixture(t);
  await writeFile(join(source, "unsafe\\\\path"), "source");
  await assert.rejects(archiveSource(source, join(root, "unsafe.tar.gz")), /Unsafe PPTist source path/);
});
