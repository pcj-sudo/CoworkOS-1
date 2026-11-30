import { createHash } from "node:crypto";
import { readFile, readdir, writeFile, access, copyFile, mkdtemp, mkdir, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { create as createTar } from "tar";
import { execFileSync } from "node:child_process";
import { resolve, join, relative, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const source = join(root, "vendor/pptist"),
  output = join(root, "web/assets/pptist/generated");
async function files(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (
    await Promise.all(
      entries
        .filter(
          (e) =>
            !["node_modules", "dist", ".git", ".DS_Store"].includes(e.name) &&
            !e.name.startsWith("._") &&
            !e.name.endsWith(".tsbuildinfo")
        )
        .map((e) => {
          if (e.isDirectory()) return files(join(dir, e.name));
          if (!e.isFile()) throw new Error(`Unsupported PPTist source entry: ${e.name}`);
          return join(dir, e.name);
        })
    )
  )
    .flat()
    .sort();
}
// Version the marker as well as hashing this script: legacy archives must never be reused.
const archivePolicy = "portable-source-v1";
export async function sourceFingerprint(directory) {
  const hash = createHash("sha256").update(await readFile(new URL(import.meta.url)));
  for (const file of await files(directory)) {
    hash.update(file.slice(directory.length));
    hash.update(await readFile(file));
  }
  return `${archivePolicy}:${hash.digest("hex")}`;
}

export async function sourceBuildRequired(directory, destination) {
  return (
    (await readFile(join(destination, ".source-hash"), "utf8").catch(() => "")) !==
    (await sourceFingerprint(directory))
  );
}

export async function archiveSource(directory, destination) {
  // Fresh regular files carry no host xattrs, ACLs, symlinks or filesystem provenance.
  // Fixed modes/timestamps and sorted explicit members make the result reproducible.
  const staging = await mkdtemp(join(tmpdir(), "cowork-pptist-source-"));
  try {
    const members = [];
    for (const file of await files(directory)) {
      const member = relative(directory, file).split(sep).join("/");
      if (!member || member.startsWith("/") || member.split("/").includes("..") || member.includes("\\")) {
        throw new Error("Unsafe PPTist source path");
      }
      const target = join(staging, member);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, await readFile(file));
      await chmod(target, 0o644);
      // node-tar treats leading @ as an archive import; ./ keeps every member literal.
      members.push(`./${member}`);
    }
    await createTar(
      {
        cwd: staging,
        file: destination,
        portable: true,
        gzip: { portable: true },
        noMtime: true,
        noDirRecurse: true
      },
      members
    );
  } finally {
    // staging is the exact private directory returned by mkdtemp above.
    await rm(staging, { recursive: true, force: true });
  }
}

async function build() {
  const fingerprint = await sourceFingerprint(source),
    marker = join(output, ".source-hash");
  if (!(await sourceBuildRequired(source, output))) return;
  const lockHash = createHash("sha256")
    .update(await readFile(join(source, "package-lock.json")))
    .digest("hex");
  const dependencyMarker = join(source, "node_modules/.atria-lock-hash");
  if (
    !(await access(join(source, "node_modules/vite/bin/vite.js")).then(
      () => true,
      () => false
    )) ||
    (await readFile(dependencyMarker, "utf8").catch(() => "")) !== lockHash
  ) {
    execFileSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: source, stdio: "inherit" }
    );
    await writeFile(dependencyMarker, lockHash);
  }
  execFileSync(
    process.execPath,
    [join(source, "node_modules/vite/bin/vite.js"), "build", "--outDir", output, "--emptyOutDir"],
    { cwd: source, stdio: "inherit" }
  );
  await copyFile(join(source, "LICENSE"), join(output, "LICENSE.txt"));
  await archiveSource(source, join(output, "source.tar.gz"));
  await writeFile(marker, fingerprint);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await build();
}
