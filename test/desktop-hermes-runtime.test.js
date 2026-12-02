import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { startManagedHermes } = createRequire(import.meta.url)("../desktop/hermes-runtime.cjs");
const { configureDesktopHermes } = createRequire(import.meta.url)("../desktop/subagent-setup.cjs");

async function fixture(t, code) {
  const root = await mkdtemp(join(tmpdir(), "cowork-hermes-host-"));
  const paths = { userData: root, logs: join(root, "logs") };
  await mkdir(paths.logs);
  await writeFile(join(root, "config.yaml"), "{}");
  const executable = join(root, "hermes-fixture");
  await writeFile(executable, `#!${process.execPath}\n${code}`, { mode: 0o700 });
  await writeFile(
    join(root, "hermes-runtime.json"),
    JSON.stringify({ enabled: true, executable, home: root })
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, paths, executable, source: { PATH: process.env.PATH } };
}

test("unconfigured Hermes is optional and explicit external URLs are never owned", async () => {
  const idle = await startManagedHermes({ userData: join(tmpdir(), "absent-hermes-host") }, {});
  assert.deepEqual(idle.env, {});
  await idle.stop();
  const external = await startManagedHermes({}, { COWORK_HERMES_URL: "http://127.0.0.1:8642" });
  assert.deepEqual(external.env, {});
  await external.stop();
});

test(
  "desktop starts an authenticated loopback Hermes and stops only its owned process",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await fixture(
      t,
      `
const { createServer } = require('node:http');
const { writeFileSync } = require('node:fs');
writeFileSync('launch.json', JSON.stringify({args:process.argv.slice(2),home:process.env.HERMES_HOME,host:process.env.API_SERVER_HOST}));
const server = createServer((req,res) => {
  if (req.headers.authorization !== 'Bearer '+process.env.API_SERVER_KEY) { res.writeHead(401); res.end('{}'); return; }
  res.end(JSON.stringify({data:[{id:'fixture'}]}));
});
server.listen(Number(process.env.API_SERVER_PORT), process.env.API_SERVER_HOST);
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`
    );
    const runtime = await startManagedHermes(f.paths, f.source);
    t.after(() => runtime.stop());
    assert.match(runtime.env.COWORK_HERMES_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(runtime.env.COWORK_HERMES_URL + "/v1/models")).status, 401);
    const launch = JSON.parse(await readFile(join(f.root, "launch.json"), "utf8"));
    assert.deepEqual(launch, { args: ["gateway", "run"], home: f.root, host: "127.0.0.1" });
    await runtime.stop();
    await runtime.stop();
    await assert.rejects(fetch(runtime.env.COWORK_HERMES_URL + "/v1/models"));
  }
);

test(
  "invalid config and native startup failure do not leave an owned process",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await fixture(t, "process.exit(12);\n");
    await assert.rejects(startManagedHermes(f.paths, f.source), /启动期间退出/);
    await writeFile(
      join(f.root, "hermes-runtime.json"),
      '{"enabled":true,"executable":"relative","home":"relative"}'
    );
    await assert.rejects(startManagedHermes(f.paths, f.source), /绝对路径/);
  }
);

test(
  "startup timeout tears down a process whose API never becomes ready",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await fixture(
      t,
      "require('node:fs').writeFileSync('pid', String(process.pid)); setInterval(()=>{}, 1000);\n"
    );
    await assert.rejects(startManagedHermes(f.paths, f.source, { timeoutMs: 500 }), /启动超时/);
    const pid = Number(await readFile(join(f.root, "pid"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
);

test(
  "Hermes tests a new provider separately and keeps the last connection until a test succeeds",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await fixture(
      t,
      `
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const config = JSON.parse(readFileSync('config.yaml', 'utf8'));
const model = config.model?.default;
const server = createServer((req,res) => {
  if (req.headers.authorization !== 'Bearer '+process.env.API_SERVER_KEY) return res.writeHead(401).end();
  if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:model}]}));
  if (req.url === '/v1/runs' && req.method === 'POST') return res.writeHead(202).end('{"run_id":"probe"}');
  if (req.url === '/v1/runs/probe') {
    const usable = model === 'independent-model' && process.env.COWORK_HERMES_DEV_MODEL_KEY === 'independent-fixture';
    return res.end(JSON.stringify({run_id:'probe',status:usable ? 'completed' : 'failed',output:usable ? 'OK' : ''}));
  }
  res.writeHead(404).end();
});
server.listen(Number(process.env.API_SERVER_PORT), process.env.API_SERVER_HOST);
`
    );
    const root = join(f.root, "harnesses", "hermes");
    await mkdir(join(root, "bin"), { recursive: true });
    await symlink(f.executable, join(root, "bin", "hermes"));
    const config = {
      modelConnections: {
        version: 1,
        activeId: "main",
        profiles: [
          {
            id: "main",
            name: "Main",
            model: "main-model",
            baseUrl: "https://main.example/v1",
            apiKey: "main-fixture"
          },
          {
            id: "independent",
            name: "Independent",
            model: "independent-model",
            baseUrl: "https://independent.example/v1",
            apiKey: "independent-fixture"
          }
        ]
      }
    };
    const args = {
      paths: f.paths,
      env: { ...f.source, ATRIA_HOME: f.root },
      config,
      beforeSave: async () => {}
    };
    const launchFile = join(f.root, "hermes-runtime.json");
    await configureDesktopHermes({ ...args, action: "reuse", profileId: "independent" });
    const saved = await readFile(launchFile, "utf8");
    assert.equal(JSON.parse(saved).profileId, "independent");
    assert.doesNotMatch(saved, /main-fixture|independent-fixture/);
    const active = await startManagedHermes(f.paths, args.env, { settings: config });
    try {
      const inspect = () =>
        fetch(active.env.COWORK_HERMES_URL + "/v1/models", {
          headers: { Authorization: `Bearer ${active.env.COWORK_HERMES_API_KEY}` }
        }).then((response) => response.json());
      assert.deepEqual(await inspect(), { data: [{ id: "independent-model" }] });
      await assert.rejects(configureDesktopHermes({ ...args, action: "reuse" }), /未通过/);
      assert.equal(await readFile(launchFile, "utf8"), saved);
      assert.deepEqual(await inspect(), { data: [{ id: "independent-model" }] });
      assert.ok(!(await readdir(root)).some((directory) => directory.startsWith("probe-")));
      await configureDesktopHermes({ ...args, action: "disable" });
    } finally {
      await active.stop();
    }
    assert.equal(JSON.parse(await readFile(launchFile, "utf8")).enabled, false);
    assert.deepEqual((await startManagedHermes(f.paths, args.env, { settings: config })).env, {});
  }
);
