import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { collectPackageLicenses, pruneHttpsPlaceholder } from "../scripts/package-licenses.mjs";
const require = createRequire(import.meta.url);
const text =
  "MIT License\nCopyright (c) Fixture Authors\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software.\nTHE SOFTWARE IS PROVIDED AS IS.\n";
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cowork-license-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appRoot = join(root, "app"),
    supplementRoot = join(root, "supplements");
  await mkdir(appRoot);
  await mkdir(supplementRoot);
  await writeFile(join(supplementRoot, "manifest.json"), "[]");
  const options = { appRoot, sourceRoot: appRoot, supplementRoot };
  const pkg = async (name, extra = {}) => {
    const dir = join(appRoot, "node_modules", name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name, version: "1.0.0", license: "MIT", ...extra })
    );
    return dir;
  };
  return { root, appRoot, supplementRoot, options, pkg };
}
test("rejects SPDX alone and README/private files without copying them", async (t) => {
  const f = await fixture(t),
    dir = await f.pkg("missing");
  await writeFile(join(dir, "README.md"), "private build notes\n" + text);
  await assert.rejects(collectPackageLicenses(f.options), /Missing full license text: missing@1.0.0/);
});
test("preserves license, NOTICE and nested license texts with exact versions and relative paths", async (t) => {
  const f = await fixture(t),
    dir = await f.pkg("ok");
  await writeFile(join(dir, "LICENSE"), text);
  await writeFile(join(dir, "NOTICE"), "Additional copyright");
  await mkdir(join(dir, "licenses"));
  await writeFile(join(dir, "licenses/subproject.txt"), text);
  await writeFile(join(dir, "README.md"), "PRIVATE");
  const result = await collectPackageLicenses(f.options);
  assert.equal(result.application[0].version, "1.0.0");
  assert.equal(result.application[0].files.length, 3);
  assert.ok(!JSON.stringify(result).includes(f.root));
  assert.ok(!JSON.stringify(result).includes("README"));
  for (const item of result.application[0].files)
    assert.equal(
      createHash("sha256")
        .update(await readFile(join(f.appRoot, "licenses/dependencies", item.path)))
        .digest("hex"),
      item.sha256
    );
});
test("uses reviewed README extraction bytes and rejects version/hash drift", async (t) => {
  const f = await fixture(t);
  await f.pkg("reviewed");
  await writeFile(join(f.supplementRoot, "README-LICENSE.txt"), text);
  const manifest = [
    {
      packages: ["reviewed"],
      version: "1.0.0",
      file: "README-LICENSE.txt",
      sourceURL: "https://example.invalid/exact.tgz#README-license-section",
      sha256: createHash("sha256").update(text).digest("hex")
    }
  ];
  await writeFile(join(f.supplementRoot, "manifest.json"), JSON.stringify(manifest));
  const result = await collectPackageLicenses(f.options);
  assert.equal(
    await readFile(join(f.appRoot, "licenses/dependencies", result.application[0].files[0].path), "utf8"),
    text
  );
  manifest[0].version = "1.0.1";
  await writeFile(join(f.supplementRoot, "manifest.json"), JSON.stringify(manifest));
  await assert.rejects(collectPackageLicenses(f.options), /version mismatch/);
  manifest[0].version = "1.0.0";
  manifest[0].sha256 = "bad";
  await writeFile(join(f.supplementRoot, "manifest.json"), JSON.stringify(manifest));
  await assert.rejects(collectPackageLicenses(f.options), /hash mismatch/);
});
test("never substitutes a hoisted source version's license", async (t) => {
  const f = await fixture(t),
    dir = await f.pkg("hoisted");
  const sourceRoot = join(f.root, "source"),
    source = join(sourceRoot, "node_modules/hoisted");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "package.json"), JSON.stringify({ name: "hoisted", version: "2.0.0" }));
  await writeFile(join(source, "LICENSE"), "WRONG VERSION " + text);
  await assert.rejects(collectPackageLicenses({ ...f.options, sourceRoot }), /source version mismatch/);
  await writeFile(join(dir, "LICENSE"), text);
  const r = await collectPackageLicenses({ ...f.options, sourceRoot });
  assert.equal(
    await readFile(join(f.appRoot, "licenses/dependencies", r.application[0].files[0].path), "utf8"),
    text
  );
});
test("pins original metadata digest with structural author comparison and rejects attribution drift", async (t) => {
  const f = await fixture(t);
  const dir = await f.pkg("reviewed", { author: { name: "Fixture Author" } });
  const raw = await readFile(join(dir, "package.json"));
  await writeFile(join(f.supplementRoot, "LICENSE"), text);
  await writeFile(
    join(f.supplementRoot, "manifest.json"),
    JSON.stringify([
      {
        packages: ["reviewed"],
        version: "1.0.0",
        file: "LICENSE",
        sha256: createHash("sha256").update(text).digest("hex"),
        sourcePackageJSONsha256: createHash("sha256").update(raw).digest("hex")
      }
    ])
  );
  assert.equal((await collectPackageLicenses(f.options)).application.length, 1);
  await f.pkg("reviewed", { author: { name: "Changed Author" } });
  await assert.rejects(collectPackageLicenses(f.options), /manifest mismatch/);
});
test("PPTist collects production closure and peer dependencies without unrelated dev packages", async (t) => {
  const f = await fixture(t),
    pptistRoot = join(f.root, "pptist");
  await mkdir(pptistRoot);
  await writeFile(
    join(pptistRoot, "package.json"),
    JSON.stringify({ dependencies: { vue: "1" }, devDependencies: { vite: "1" } })
  );
  for (const name of ["vue", "peer", "vite"]) {
    const dir = join(pptistRoot, "node_modules", name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name,
        version: "1.2.3",
        ...(name === "vue" ? { peerDependencies: { peer: "1" } } : {})
      })
    );
    if (name !== "vite") await writeFile(join(dir, "LICENSE"), text);
  }
  const result = await collectPackageLicenses({ ...f.options, pptistRoot });
  assert.deepEqual(result.pptist.map((p) => p.name).sort(), ["peer", "vue"]);
});
test("prunes only empty https placeholder; rejects changed version or executable content", async (t) => {
  const f = await fixture(t);
  const placeholder = {
    license: "ISC",
    description: "https mediation",
    author: "hardus van der berg <hardus@sunfork.com> (http://www.sunfork.com)",
    main: "index.js"
  };
  const dir = await f.pkg("https", placeholder);
  assert.equal(await pruneHttpsPlaceholder(f.appRoot), true);
  assert.deepEqual(await readdir(join(f.appRoot, "node_modules")), []);
  await f.pkg("https", { version: "2.0.0" });
  await assert.rejects(pruneHttpsPlaceholder(f.appRoot), /Refusing/);
  await f.pkg("https", { ...placeholder, exports: "./index.js" });
  await assert.rejects(pruneHttpsPlaceholder(f.appRoot), /Refusing/);
  await f.pkg("https", placeholder);
  await writeFile(join(dir, "index.js"), "export default 1");
  await assert.rejects(pruneHttpsPlaceholder(f.appRoot), /Refusing/);
});
test("builder FileMatcher excludes development caches and Apple metadata, retains runtime cache modules", async (t) => {
  const f = await fixture(t);
  const { FileMatcher } = require("app-builder-lib/out/fileMatcher.js");
  const config = require("../electron-builder.config.cjs");
  const filter = new FileMatcher(f.appRoot, "unused", (x) => x, [
    "**/*",
    ...config.files.filter((p) => p.startsWith("!"))
  ]).createFilter();
  for (const [path, expected] of [
    ["node_modules/deepmerge/.eslintcache", false],
    ["node_modules/deepmerge/._LICENSE", false],
    ["node_modules/deepmerge/.cache/developer", false],
    ["node_modules/deepmerge/.DS_Store", false],
    ["node_modules/lru-cache/dist/index.js", true],
    ["node_modules/thing/cache.js", true]
  ]) {
    const file = join(f.appRoot, path);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "fixture");
    assert.equal(filter(file, await stat(file)), expected, path);
  }
});
