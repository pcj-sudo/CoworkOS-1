import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { createBuiltinTools } from "../dist/src/tools/builtin.js";
import { createImageTools } from "../dist/src/tools/read-image.js";
import { ProtectedPaths } from "../dist/src/tools/protected-paths.js";
import { resolveCapabilities } from "../dist/src/runtime/task-capabilities.js";

async function fixture(t, overrides = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cowork-local-access-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  const scratch = join(base, "agent");
  const outside = join(base, "outside");
  await Promise.all([project, scratch, outside].map((path) => mkdir(path)));
  const tools = createBuiltinTools({ rootDirectory: scratch, projectDirectory: project, ...overrides });
  const execute = (name, input) => tools.get(name).execute(input);
  return { base, project, scratch, outside, tools, execute };
}

test("ordinary relative paths always select the project, regardless of which copies exist", async (t) => {
  const { project, scratch, execute } = await fixture(t);
  await writeFile(join(project, "same.txt"), "project");
  await writeFile(join(scratch, "same.txt"), "scratch");
  assert.equal((await execute("read_file", { path: "same.txt" })).content, "project");
  await execute("apply_patch", { path: "same.txt", oldText: "project", newText: "patched" });
  await execute("write_file", { path: "same.txt", content: "replaced" });
  assert.equal(await readFile(join(project, "same.txt"), "utf8"), "replaced");
  assert.equal(await readFile(join(scratch, "same.txt"), "utf8"), "scratch");
  await writeFile(join(scratch, "private-only.txt"), "private");
  await assert.rejects(() => execute("read_file", { path: "private-only.txt" }), { code: "ENOENT" });
  await execute("write_file", { path: "private-only.txt", content: "new project file" });
  assert.equal(await readFile(join(project, "private-only.txt"), "utf8"), "new project file");
  assert.equal(await readFile(join(scratch, "private-only.txt"), "utf8"), "private");
  await execute("write_file", { path: "new/nested.txt", content: "created" });
  assert.equal(await readFile(join(project, "new/nested.txt"), "utf8"), "created");
});

test("explicit scratch aliases win over existing project copies for reads, writes and new files", async (t) => {
  const { project, scratch, execute } = await fixture(t);
  for (const alias of ["work", "deliverables", "logs"]) {
    await mkdir(join(project, alias));
    await mkdir(join(scratch, alias));
    await writeFile(join(project, alias, "same.txt"), "project");
    await writeFile(join(scratch, alias, "same.txt"), "scratch");
    assert.equal((await execute("read_file", { path: `${alias}/same.txt` })).content, "scratch");
    await execute("write_file", { path: `${alias}/same.txt`, content: "changed" });
    await execute("write_file", { path: `${alias}/new.txt`, content: "new" });
    assert.equal(await readFile(join(scratch, alias, "same.txt"), "utf8"), "changed");
    assert.equal(await readFile(join(scratch, alias, "new.txt"), "utf8"), "new");
    assert.equal(await readFile(join(project, alias, "same.txt"), "utf8"), "project");
  }
});

test("absolute paths and parent traversal support existing and new local targets", async (t) => {
  const { outside, execute } = await fixture(t);
  for (const path of [join(outside, "absolute.txt"), "../outside/relative.txt"]) {
    await execute("write_file", { path, content: "original" });
    assert.equal((await execute("read_file", { path })).content, "original");
    await execute("apply_patch", { path, oldText: "original", newText: "updated" });
  }
  assert.equal(await readFile(join(outside, "absolute.txt"), "utf8"), "updated");
  assert.equal(await readFile(join(outside, "relative.txt"), "utf8"), "updated");
});

test("symlinked files and directories can reach external local targets", async (t) => {
  const { project, outside, execute } = await fixture(t);
  await writeFile(join(outside, "file.txt"), "original");
  await symlink(outside, join(project, "shortcut"), "dir");
  await symlink(join(outside, "file.txt"), join(project, "file-link.txt"));
  assert.equal((await execute("read_file", { path: "shortcut/file.txt" })).content, "original");
  await execute("apply_patch", { path: "file-link.txt", oldText: "original", newText: "patched" });
  await execute("write_file", { path: "shortcut/file.txt", content: "replaced" });
  await execute("write_file", { path: "shortcut/new/nested.txt", content: "created" });
  assert.equal(await readFile(join(outside, "file.txt"), "utf8"), "replaced");
  assert.equal(await readFile(join(outside, "new/nested.txt"), "utf8"), "created");
  assert.equal((await execute("run_command", { command: "pwd", cwd: "shortcut" })).stdout.trim(), outside);
});

test("legacy write flags and protected-path helpers are ignored by builtin tools", async (t) => {
  const { project, scratch, outside } = await fixture(t);
  const capabilities = resolveCapabilities(
    { projectWrite: false, shell: false, evalPaths: ["eval/"] },
    { COWORK_PROJECT_WRITE: "0" }
  );
  // Deliberately pass legacy false values directly as well as resolving the old environment preset.
  const tools = createBuiltinTools({
    rootDirectory: scratch,
    projectDirectory: project,
    allowProjectWrites: false,
    capabilities: { ...capabilities, projectWrite: false, shell: false },
    protectedPaths: new ProtectedPaths({
      root: project,
      patterns: ["eval/", "tests/"],
      protectedRoots: [outside]
    })
  });
  for (const path of ["eval/score.py", "tests/fixture.txt", join(outside, "install/src/runtime.txt")]) {
    await tools.get("write_file").execute({ path, content: "original" });
    await tools.get("apply_patch").execute({ path, oldText: "original", newText: "changed" });
    assert.equal((await tools.get("read_file").execute({ path })).content, "changed");
  }
  assert.equal(await readFile(join(project, "eval/score.py"), "utf8"), "changed");
  assert.equal(await readFile(join(outside, "install/src/runtime.txt"), "utf8"), "changed");
  const result = await tools
    .get("run_command")
    .execute({ command: "printf hello | tr a-z A-Z > shell.txt; pwd" });
  assert.equal(result.stdout.trim(), project);
  assert.equal(await readFile(join(project, "shell.txt"), "utf8"), "HELLO");
});

test("commands default to project cwd and accept relative, absolute and scratch cwd", async (t) => {
  const { project, scratch, outside, execute } = await fixture(t);
  await mkdir(join(project, "subdir"));
  await mkdir(join(scratch, "work"));
  for (const [cwd, expected] of [
    [undefined, project],
    ["subdir", join(project, "subdir")],
    [outside, outside],
    ["../outside", outside],
    ["work", join(scratch, "work")]
  ]) {
    assert.equal(
      (await execute("run_command", { command: "pwd", ...(cwd === undefined ? {} : { cwd }) })).stdout.trim(),
      expected
    );
  }
});

test("explicit command arguments preserve spaces, parentheses, quotes and shell metacharacters", async (t) => {
  const { execute } = await fixture(t);
  const args = [
    "with spaces",
    "parentheses()",
    "single'quote",
    'double"quote',
    "literal | pipe > output",
    "$HOME; echo unexpected"
  ];
  const result = await execute("run_command", {
    command: process.execPath,
    args: ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args]
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

test("without a project local file paths and shell commands default to rootDirectory", async (t) => {
  const { scratch } = await fixture(t);
  const tools = createBuiltinTools({ rootDirectory: scratch, allowProjectWrites: false });
  await tools.get("write_file").execute({ path: "new.txt", content: "root" });
  assert.equal(await readFile(join(scratch, "new.txt"), "utf8"), "root");
  assert.equal((await tools.get("run_command").execute({ command: "pwd" })).stdout.trim(), scratch);
  assert.equal(
    (await tools.get("run_command").execute({ command: "printf hello | tr a-z A-Z" })).stdout.trim(),
    "HELLO"
  );
});

test("builtin image reading accepts project and external absolute paths through the local resolver", async (t) => {
  const { project, outside, execute } = await fixture(t, { supportsImages: true });
  const data = PNG.sync.write(new PNG({ width: 2, height: 2 }));
  const paths = [join(project, "project.png"), join(outside, "external.png")];
  for (const path of paths) {
    await writeFile(path, data);
    const result = await execute("read_image", { path });
    assert.equal(result.details.mode, "direct");
    assert.equal(result.content.find((block) => block.type === "image").data, data.toString("base64"));
  }
  const compared = await execute("read_images", { images: paths.map((path) => ({ path })) });
  assert.equal(compared.details.count, 2);
});

test("Task image scope and readers without a resolver retain their selected-root boundaries", async (t) => {
  const { project, scratch, outside } = await fixture(t);
  const data = PNG.sync.write(new PNG({ width: 2, height: 2 }));
  const external = join(outside, "external.png");
  await writeFile(external, data);
  await writeFile(join(project, "inside.png"), data);
  await symlink(external, join(project, "linked.png"));
  let resolverCalls = 0;
  const withResolver = createImageTools({
    rootDirectory: scratch,
    taskDirectory: project,
    supportsImages: true,
    resolveWorkPath: async () => {
      resolverCalls += 1;
      return external;
    }
  });
  const standalone = createImageTools({ rootDirectory: project, supportsImages: true });
  for (const path of [external, "../outside/external.png", "linked.png"]) {
    await assert.rejects(() => withResolver.read_image.execute({ path, scope: "task" }), /escapes/);
    await assert.rejects(() => standalone.read_image.execute({ path }), /escapes/);
  }
  assert.equal(resolverCalls, 0, "Task image paths must never delegate to the work resolver");
  assert.equal(
    (await withResolver.read_image.execute({ path: join(project, "inside.png"), scope: "task" })).details
      .scope,
    "task"
  );
  assert.equal(
    (await standalone.read_image.execute({ path: join(project, "inside.png") })).details.mode,
    "direct"
  );
});

test("framework transcript and state remain protected through absolute paths and symlinks", async (t) => {
  const { project, scratch, execute } = await fixture(t);
  await mkdir(join(scratch, "context"));
  for (const name of ["messages.json", "state.json"]) {
    const target = join(scratch, "context", name);
    await writeFile(target, "original");
    await symlink(target, join(project, name));
    for (const path of [target, name]) {
      assert.equal((await execute("read_file", { path })).content, "original");
      await assert.rejects(() => execute("write_file", { path, content: "changed" }), /framework-managed/);
      await assert.rejects(
        () => execute("apply_patch", { path, oldText: "original", newText: "changed" }),
        /framework-managed/
      );
    }
    assert.equal(await readFile(target, "utf8"), "original");
  }
  await execute("write_file", { path: join(scratch, "context/memory.md"), content: "notes" });
  assert.equal(await readFile(join(scratch, "context/memory.md"), "utf8"), "notes");
});

test("artifact routing preserves structural boundaries despite unrestricted local access", async (t) => {
  const { scratch, project, outside } = await fixture(t);
  const artifacts = join(scratch, "published");
  await mkdir(artifacts);
  const tools = createBuiltinTools({
    rootDirectory: scratch,
    projectDirectory: project,
    artifactDirectory: artifacts
  });
  await tools.get("write_file").execute({ path: "artifacts/report.txt", content: "report" });
  assert.equal(await readFile(join(artifacts, "report.txt"), "utf8"), "report");
  await symlink(outside, join(artifacts, "escape"), "dir");
  await assert.rejects(
    () => tools.get("write_file").execute({ path: "artifacts/escape/new.txt", content: "bad" }),
    /artifact.*symbolic links/
  );
  await assert.rejects(
    () => tools.get("write_file").execute({ path: "artifacts/../escaped.txt", content: "bad" }),
    /artifact/
  );
});
