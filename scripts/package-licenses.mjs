import { readFile, readdir, mkdir, writeFile, lstat, rm } from "node:fs/promises";
import { join, dirname, resolve, relative } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const exists = async (file) =>
  lstat(file).then(
    () => true,
    () => false
  );
const safe = (value) => encodeURIComponent(value);

// Read only license-shaped entries, never README, caches, user data or arbitrary package trees.
async function licenseFiles(directory, prefix = "") {
  const result = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (!prefix && !/^(licen[cs]e|notice|copying|copyright)([._-]|$|s$)/i.test(entry.name)) continue;
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile()) result.push({ name, bytes: await readFile(join(directory, entry.name)) });
    else if (entry.isDirectory()) result.push(...(await licenseFiles(join(directory, entry.name), name)));
    else throw new Error(`Unsupported license symlink: ${name}`);
  }
  return result;
}

async function installedPackages(modules) {
  const result = [];
  if (!(await exists(modules))) return result;
  for (const entry of await readdir(modules, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const directory = join(modules, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Package symlink is not permitted: ${entry.name}`);
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("@")) result.push(...(await installedPackages(directory)));
    else {
      const manifest = await json(join(directory, "package.json"));
      if (manifest.name === "https") {
        await verifyHttpsPlaceholder(directory);
        continue;
      }
      result.push({ directory, manifest });
      result.push(...(await installedPackages(join(directory, "node_modules"))));
    }
  }
  return result;
}

// Resolve exactly as Node does, without executing third-party package code.
async function resolvePackage(from, name, boundary) {
  let current = from;
  while (current.startsWith(boundary)) {
    const candidate = join(current, "node_modules", name);
    if (await exists(join(candidate, "package.json"))) return candidate;
    if (current === boundary) break;
    current = dirname(current);
  }
  throw new Error(`Missing production dependency ${name}`);
}

export async function productionPackages(root) {
  const pending = [root],
    seen = new Set(),
    packages = [];
  while (pending.length) {
    const directory = pending.shift();
    if (seen.has(directory)) continue;
    seen.add(directory);
    const manifest = await json(join(directory, "package.json"));
    if (manifest.name === "https") {
      await verifyHttpsPlaceholder(directory);
      continue; // No executable source can enter a browser bundle from this empty placeholder.
    }
    if (directory !== root) packages.push({ directory, manifest });
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      try {
        pending.push(await resolvePackage(directory, name, root));
      } catch (error) {
        if (!manifest.optionalDependencies?.[name]) throw error;
      }
    }
    for (const name of Object.keys(manifest.peerDependencies || {})) {
      try {
        pending.push(await resolvePackage(directory, name, root));
      } catch (error) {
        if (!manifest.peerDependenciesMeta?.[name]?.optional) throw error;
      }
    }
  }
  return packages;
}

async function collectGroup(packages, group, output, sourceRoot, supplements, supplementRoot) {
  const inventory = [];
  for (const { directory, manifest } of packages.sort((a, b) => a.directory.localeCompare(b.directory))) {
    const { name, version, license } = manifest;
    if (!name || !version) throw new Error("Package identity missing");
    let files = await licenseFiles(directory);
    // Builder may filter README/license subdirectories. Only accept an identical installed package.
    if (sourceRoot) {
      const source = join(sourceRoot, relative(group.root, directory));
      if (await exists(join(source, "package.json"))) {
        const original = await json(join(source, "package.json"));
        if (original.name !== name || original.version !== version) {
          // Builder can hoist a different installed version to the same relative path.
          // Never substitute that version's text; a self-contained packed license is valid.
          if (!files.some((file) => /licen[cs]e|copying/i.test(file.name) && file.bytes.length > 100))
            throw new Error(`License source version mismatch: ${name}@${version}`);
        } else {
          const originals = await licenseFiles(source);
          files = [...originals, ...files.filter((file) => !originals.some((x) => x.name === file.name))];
        }
      }
    }
    if (
      !files.some((file) => /licen[cs]e|copying/i.test(file.name) && file.bytes.length > 100) &&
      supplements.some((item) => item.packages.includes(name)) &&
      !supplements.some((item) => item.packages.includes(name) && item.version === version)
    ) {
      throw new Error(`Supplement version mismatch: ${name}@${version}`);
    }
    for (const item of supplements.filter(
      (item) => item.packages.includes(name) && item.version === version
    )) {
      if (item.sourcePackageJSONsha256) {
        const originalPath = sourceRoot
          ? join(sourceRoot, relative(group.root, directory), "package.json")
          : join(directory, "package.json");
        const originalBytes = await readFile(originalPath);
        const original = JSON.parse(originalBytes);
        if (
          sha256(originalBytes) !== item.sourcePackageJSONsha256 ||
          !isDeepStrictEqual(original.author, manifest.author) ||
          !isDeepStrictEqual(original.license, manifest.license)
        )
          throw new Error(`Supplement package manifest mismatch: ${name}@${version}`);
      }
      const bytes = await readFile(join(supplementRoot, item.file));
      if (sha256(bytes) !== item.sha256) throw new Error(`Supplement hash mismatch: ${name}@${version}`);
      files.push({ name: `supplement/${item.file.split("/").pop()}`, bytes, sourceURL: item.sourceURL });
    }
    // A SPDX label, NOTICE alone or empty file cannot satisfy the complete license requirement.
    if (!files.some((file) => /licen[cs]e|copying/i.test(file.name) && file.bytes.length > 100)) {
      throw new Error(`Missing full license text: ${name}@${version}`);
    }
    const identity = `${safe(name)}@${safe(version)}-${sha256(Buffer.from(relative(group.root, directory))).slice(0, 8)}`;
    const entry = {
      name,
      version,
      license: license ?? null,
      packagePath: relative(group.root, directory).split("\\").join("/"),
      files: []
    };
    for (const file of files) {
      const target = join(output, group.name, identity, file.name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.bytes);
      entry.files.push({
        path: `${group.name}/${identity}/${file.name}`,
        sha256: sha256(file.bytes),
        ...(file.sourceURL ? { sourceURL: file.sourceURL } : {})
      });
    }
    inventory.push(entry);
  }
  return inventory;
}

export async function collectPackageLicenses({
  appRoot,
  sourceRoot = repository,
  output = join(appRoot, "licenses/dependencies"),
  pptistRoot,
  supplementRoot = join(sourceRoot, "licenses/third-party")
}) {
  const supplements = await json(join(supplementRoot, "manifest.json"));
  const result = {
    schemaVersion: 1,
    application: await collectGroup(
      await installedPackages(join(appRoot, "node_modules")),
      { name: "application", root: appRoot },
      output,
      sourceRoot,
      supplements,
      supplementRoot
    )
  };
  if (pptistRoot)
    result.pptist = await collectGroup(
      await productionPackages(pptistRoot),
      { name: "pptist", root: pptistRoot },
      output,
      null,
      supplements,
      supplementRoot
    );
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "manifest.json"), JSON.stringify(result, null, 2) + "\n");
  return result;
}

// The obsolete npm placeholder contains no implementation. Node's https builtin wins
// over bare imports; reject any future version/content instead of stripping real code.
async function verifyHttpsPlaceholder(target) {
  const entries = await readdir(target);
  const raw = await readFile(join(target, "package.json"));
  const manifest = JSON.parse(raw);
  const originalHash = "30cc493ed51f008e9e1d0d0730759183294f9d1b39798032ee341dc6a17399f7";
  const normalized = {
    name: "https",
    version: "1.0.0",
    description: "https mediation",
    author: "hardus van der berg <hardus@sunfork.com> (http://www.sunfork.com)",
    license: "ISC",
    ...(manifest.main === "index.js" ? { main: "index.js" } : {})
  };
  if (
    (sha256(raw) !== originalHash && !isDeepStrictEqual(manifest, normalized)) ||
    entries.length !== 1 ||
    entries[0] !== "package.json" ||
    manifest.name !== "https" ||
    manifest.version !== "1.0.0" ||
    ("main" in manifest && manifest.main !== "index.js") ||
    ["module", "exports", "bin"].some((key) => key in manifest)
  ) {
    throw new Error("Refusing to prune non-placeholder https package");
  }
  const { builtinModules } = await import("node:module");
  if (
    !builtinModules.includes("https") ||
    (await import("https")).default !== (await import("node:https")).default
  )
    throw new Error("https builtin verification failed");
  if ((await lstat(target)).isSymbolicLink()) throw new Error("Refusing https symlink");
}

export async function pruneHttpsPlaceholder(appRoot) {
  const target = resolve(appRoot, "node_modules/https");
  if (!(await exists(target))) return false;
  await verifyHttpsPlaceholder(target);
  // Verified absolute target is specifically this packaged app's empty placeholder.
  await rm(target, { recursive: true });
  return true;
}

export async function afterPack(context) {
  const resources =
    context.electronPlatformName === "darwin"
      ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app/Contents/Resources`)
      : join(context.appOutDir, "resources");
  const appRoot = join(resources, "app");
  await pruneHttpsPlaceholder(appRoot);
  await collectPackageLicenses({
    appRoot,
    sourceRoot: context.packager.info.appDir,
    pptistRoot: (await exists(join(appRoot, "web/assets/pptist/generated/index.html")))
      ? join(context.packager.info.appDir, "vendor/pptist")
      : undefined
  });
}
