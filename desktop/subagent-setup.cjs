const fs = require("node:fs/promises");
const path = require("node:path");
const {
  startManagedHermes,
  readHermesLaunchConfig,
  saveHermesLaunchConfig
} = require("./hermes-runtime.cjs");

async function configureDesktopHermes({ paths, env, config, action, profileId, beforeSave }) {
  if (env.COWORK_HERMES_URL?.trim()) throw new Error("当前 Hermes 连接由启动设置提供。");
  if (action === "disable") {
    const existing = await readHermesLaunchConfig(paths);
    await beforeSave();
    await saveHermesLaunchConfig(paths, { ...existing, enabled: false });
    return;
  }

  const { managedHermesDirectory } = await import("../dist/src/runtime/subagent-backends/dev-settings.js");
  const { managedHermesExecutable } = await import("../dist/src/runtime/subagent-backends/hermes-install.js");
  const executable = managedHermesExecutable(env);
  if (!executable) throw new Error("请先安装 Hermes。");
  const root = managedHermesDirectory(env);
  const launch = { enabled: true, executable, home: path.join(root, "home"), provider: "dev", profileId };
  // The active gateway and its memory can stay open while a candidate connection is tested.
  const home = await fs.mkdtemp(path.join(root, "probe-"));
  let probe;
  try {
    probe = await startManagedHermes(paths, env, {
      config: { ...launch, home },
      settings: config,
      connectionTest: true
    });
    const { HermesBackend } = await import("../dist/src/runtime/subagent-backends/hermes.js");
    const agent = new HermesBackend({
      url: probe.env.COWORK_HERMES_URL,
      apiKey: probe.env.COWORK_HERMES_API_KEY,
      observationTimeoutMs: 45_000
    });
    const result = await agent.run({
      callId: `dev-setup-${Date.now()}`,
      task: "Connection test only. Use no tools. Reply OK."
    });
    if (result.status !== "completed") throw new Error("Hermes 未通过所选模型的连接测试，请检查模型和网关。");
  } finally {
    try {
      await probe?.stop();
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  }
  await beforeSave();
  await saveHermesLaunchConfig(paths, launch);
}

module.exports = { configureDesktopHermes };
