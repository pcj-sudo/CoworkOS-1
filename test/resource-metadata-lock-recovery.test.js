import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ApplicationRegistry } from "../dist/src/applications/registry.js";
import { ResourceStore } from "../dist/src/applications/resource-store.js";
import { textRuntimeAdapter } from "../dist/src/applications/adapters/text-runtime-adapter.js";

const actor = { type: "user", id: "local" };
const storeAt = (root) => new ResourceStore(root, new ApplicationRegistry().register(textRuntimeAdapter));
const moduleUrl = (path) => new URL(`../dist/src/${path}.js`, import.meta.url).href;

function message(child, type) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", received);
      child.off("exit", exited);
    };
    const received = (value) => {
      if (value?.type !== type) return;
      cleanup();
      resolve(value);
    };
    const exited = (code, signal) => {
      cleanup();
      reject(new Error(`child exited before ${type}: ${code ?? signal}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`child did not send ${type}`));
    }, 5000);
    child.on("message", received);
    child.once("exit", exited);
  });
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "atria-resource-metadata-lock-"));
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  });
  const store = storeAt(root);
  const { resource } = await store.createResource({
    appType: "text-editor",
    kind: "text/markdown",
    title: "restart.md",
    initialContent: "saved",
    actor
  });
  const resourceId = resource.resourceId;
  const directory = join(root, "applications/text-editor/resources", resourceId);
  const target = join(directory, "metadata.json");
  const child = (lines) => {
    const processChild = spawn(process.execPath, ["--input-type=module", "-e", lines.join("\n")], {
      cwd: root,
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^(?:COWORK_|ATRIA_|PI_|SERPER_)/.test(key))
      ),
      stdio: ["ignore", "ignore", "pipe", "ipc"]
    });
    children.push(processChild);
    let errors = "";
    processChild.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    processChild.on("error", (error) => {
      errors += error.message;
    });
    processChild.errors = () => errors;
    return processChild;
  };
  const hold = () =>
    child([
      `import {withFileLock} from ${JSON.stringify(moduleUrl("storage/file-lock"))};`,
      `await withFileLock(${JSON.stringify(target)}, async () => {`,
      "  process.send({type:'ready'});",
      "  await new Promise(resolve => process.once('message', value => {",
      "    if(value.type === 'abandon') process.exit(0);",
      "    resolve();",
      "  }));",
      "}, {recoverDeadOwner:true});",
      "process.disconnect();"
    ]);
  return { root, store, resourceId, directory, target, child, hold };
}

const insert = (resourceId, operationId, text, baseRevision) => ({
  resourceId,
  operationId,
  appType: "text-editor",
  operationType: "text.insert",
  baseRevision,
  payload: { at: 0, text },
  actor
});

test(
  "a fresh abandoned metadata lock is recovered on restart without changing saved state",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    await f.store.applyOperation(insert(f.resourceId, "saved-edit", "77 ", 0));
    await f.store.saveSelection({
      resourceId: f.resourceId,
      schema: "text.range/v1",
      data: { anchor: 0, head: 2 },
      actor
    });
    const before = await f.store.readResource("text-editor", f.resourceId);
    const files = ["metadata.json", "operations.jsonl", "selection.json"];
    const bytes = await Promise.all(files.map((file) => readFile(join(f.directory, file), "utf8")));
    const child = f.hold();
    await message(child, "ready");
    const owner = JSON.parse(await readFile(`${f.target}.lock/owner.json`, "utf8"));
    assert.equal(owner.pid, child.pid);
    assert.equal(owner.host, hostname());
    assert.ok(Date.now() - Date.parse(owner.acquiredAt) < 1000);
    const closed = once(child, "close");
    child.send({ type: "abandon" });
    await closed;
    assert.equal(child.exitCode, 0, child.errors());
    const started = performance.now();
    const after = await storeAt(f.root).readResource("text-editor", f.resourceId);
    assert.ok(performance.now() - started < 1000, "restart read must recover a fresh lock within one second");
    assert.deepEqual(after, before);
    assert.deepEqual(
      await Promise.all(files.map((file) => readFile(join(f.directory, file), "utf8"))),
      bytes
    );
    await assert.rejects(readFile(`${f.target}.lock/owner.json`), { code: "ENOENT" });
  }
);

test("a live metadata owner keeps its lock until release", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const child = f.hold();
  await message(child, "ready");
  const owner = await readFile(`${f.target}.lock/owner.json`, "utf8");
  let completed = false;
  const pending = storeAt(f.root)
    .readResource("text-editor", f.resourceId)
    .then((read) => {
      completed = true;
      return read;
    });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(completed, false);
  assert.equal(await readFile(`${f.target}.lock/owner.json`, "utf8"), owner);
  const closed = once(child, "close");
  child.send({ type: "release" });
  assert.equal((await pending).snapshot.content, "saved");
  await closed;
  assert.equal(child.exitCode, 0, child.errors());
  await assert.rejects(readFile(`${f.target}.lock/owner.json`), { code: "ENOENT" });
});

test(
  "separate processes serialize metadata writes and reject a stale revision without losing an edit",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    const child = f.child([
      `import {ResourceStore} from ${JSON.stringify(moduleUrl("applications/resource-store"))};`,
      `import {ApplicationRegistry} from ${JSON.stringify(moduleUrl("applications/registry"))};`,
      `import {textRuntimeAdapter} from ${JSON.stringify(moduleUrl("applications/adapters/text-runtime-adapter"))};`,
      `const store = new ResourceStore(${JSON.stringify(f.root)},new ApplicationRegistry().register(textRuntimeAdapter));`,
      "process.send({type:'ready'});",
      "await new Promise(resolve => process.once('message',resolve));",
      "try {",
      `  const result = await store.applyOperation(${JSON.stringify(insert(f.resourceId, "child-edit", "C", 0))});`,
      "  process.send({type:'result',revision:result.resource.revision});",
      "} catch(error) { process.send({type:'result',error:error.code}); }",
      "process.disconnect();"
    ]);
    await message(child, "ready");
    const result = message(child, "result");
    const closed = once(child, "close");
    child.send({ type: "write" });
    const local = await storeAt(f.root)
      .applyOperation(insert(f.resourceId, "parent-edit", "P", 0))
      .then(
        (value) => ({ revision: value.resource.revision }),
        (error) => ({ error: error.code })
      );
    const remote = await result;
    await closed;
    assert.equal(child.exitCode, 0, child.errors());
    assert.equal([local, remote].filter((value) => value.revision === 1).length, 1);
    assert.equal([local, remote].filter((value) => value.error === "revision_conflict").length, 1);
    const read = await f.store.readResource("text-editor", f.resourceId);
    const childWon = remote.revision === 1;
    assert.equal(read.resource.revision, 1);
    assert.equal(read.snapshot.content, childWon ? "Csaved" : "Psaved");
    assert.equal(read.operations.length, 1);
    await storeAt(f.root).applyOperation(
      insert(f.resourceId, childWon ? "parent-edit" : "child-edit", childWon ? "P" : "C", 1)
    );
    const final = await f.store.readResource("text-editor", f.resourceId);
    assert.equal(final.resource.revision, 2);
    assert.equal(final.snapshot.content, childWon ? "PCsaved" : "CPsaved");
    assert.equal(final.operations.length, 2);
    await assert.rejects(readFile(`${f.target}.lock/owner.json`), { code: "ENOENT" });
  }
);
