import { mkdir } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { withFileLock } from "../../storage/file-lock.js";
import { executeForegroundCommand } from "../../tools/foreground-command.js";
import { proxyEnvironment } from "../http-transport.js";
import { managedHermesDirectory } from "./dev-settings.js";
import { executablePath } from "./native-cli.js";

export function managedHermesExecutable(env: NodeJS.ProcessEnv) {
  return executablePath([join(managedHermesDirectory(env), "bin", "hermes")]);
}

export function hermesInstaller(env: NodeJS.ProcessEnv) {
  if (process.platform !== "darwin") return;
  return executablePath(
    (env.PATH ?? "")
      .split(delimiter)
      .filter(isAbsolute)
      .map((dir) => join(dir, "uv"))
  );
}

export async function installHermes(env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const uv = hermesInstaller(env);
  if (!uv) throw new Error("请先安装 uv。");
  const root = managedHermesDirectory(env);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await withFileLock(
    root,
    async () => {
      signal.throwIfAborted();
      if (managedHermesExecutable(env)) return;
      const proxies = Object.fromEntries(
        Object.entries(env).filter(([name]) => /^(?:http|https|no)_proxy$/i.test(name))
      );
      await executeForegroundCommand(
        uv,
        [
          "--no-config",
          "tool",
          "install",
          "--python",
          "3.14",
          "--default-index",
          "https://pypi.org/simple",
          "hermes-agent==0.19.0",
          "--with",
          "aiohttp==3.14.1"
        ],
        {
          cwd: root,
          shell: false,
          timeoutMs: 8 * 60_000,
          maxOutputBytes: 4 * 1024 * 1024,
          signal,
          env: {
            ...proxyEnvironment({}, proxies),
            HOME: env.HOME,
            PATH: env.PATH,
            ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
            UV_TOOL_DIR: join(root, "tools"),
            UV_TOOL_BIN_DIR: join(root, "bin"),
            UV_PYTHON_INSTALL_DIR: join(root, "python"),
            UV_CACHE_DIR: join(root, "cache"),
            UV_NO_PROGRESS: "1"
          }
        }
      );
      if (!managedHermesExecutable(env)) throw new Error("未找到已安装的 Hermes。");
    },
    { recoverDeadOwner: true }
  );
}
