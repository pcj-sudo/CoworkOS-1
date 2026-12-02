import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { withFileLock } from "../../storage/file-lock.js";
import { executeForegroundCommand } from "../../tools/foreground-command.js";
import { createHttpTransport } from "../http-transport.js";
import { managedClaudeDirectory } from "./dev-settings.js";
import { nativeCliExecutable, nativeCliSpecs } from "./native-cli.js";

// Native platform archives published by Anthropic on the official npm registry.
const version = "2.1.334";
const integrity = {
  arm64: "azMyWQtTR4f3I5rdlTHXu++Uj/4R0uW6hyZO/S1gD/b2EmTJAOb42wg9kD0ForO8kJJ7quGueTYv9s+sIDGUNw==",
  x64: "qTPUABFnIlOutg+ZBZV7efU9CRpYxfj27aLEn/lkC7SGTZOexHZ9U6tM2MsYg2QveWo3HO4ubXtTQTdfUaqsuw=="
};
const architecture = process.arch === "arm64" || process.arch === "x64" ? process.arch : undefined;
export const canInstallClaude = process.platform === "darwin" && architecture !== undefined;

export async function installClaude(env: NodeJS.ProcessEnv, cancellation: AbortSignal) {
  if (!canInstallClaude || !architecture) throw new Error("Claude Code 安装目前支持 macOS。");
  const target = managedClaudeDirectory(env);
  const parent = dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await withFileLock(
    target,
    async () => {
      cancellation.throwIfAborted();
      if (nativeCliExecutable(nativeCliSpecs.claudeCode, env)) return;
      const transport = createHttpTransport(env);
      const stage = await mkdtemp(join(parent, ".claude-code-"));
      const signal = AbortSignal.any([cancellation, AbortSignal.timeout(5 * 60_000)]);
      try {
        const pkg = `claude-code-darwin-${architecture}`;
        const response = await transport.fetch(
          `https://registry.npmjs.org/@anthropic-ai/${pkg}/-/${pkg}-${version}.tgz`,
          { signal, redirect: "error" }
        );
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new Error("Claude Code 下载失败，请检查网络后重试。");
        }
        const archive = join(stage, "download.tgz");
        const hash = createHash("sha512");
        let size = 0;
        const checksum = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;
            if (size > 512 * 1024 * 1024) done(new Error("Claude Code 下载超过大小限制。"));
            else {
              hash.update(chunk);
              done(null, chunk);
            }
          }
        });
        await pipeline(
          response.body as ReadableStream<Uint8Array>,
          checksum,
          createWriteStream(archive, { mode: 0o600 }),
          { signal }
        );
        if (hash.digest("base64") !== integrity[architecture])
          throw new Error("Claude Code 安装包校验失败。");
        const extracted = join(stage, "native");
        await mkdir(extracted, { mode: 0o700 });
        const options = {
          cwd: extracted,
          env: { PATH: "/usr/bin:/bin", HOME: stage, ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE },
          shell: false,
          timeoutMs: 60_000,
          maxOutputBytes: 32 * 1024,
          signal
        };
        await executeForegroundCommand(
          "/usr/bin/tar",
          ["-xzf", archive, "--strip-components", "1", "package/claude", "package/LICENSE.md"],
          options
        );
        const executable = join(extracted, "claude");
        await chmod(executable, 0o700);
        const verified = await executeForegroundCommand(executable, ["--version"], options);
        if (!verified.stdout.trim().startsWith(`${version} `)) throw new Error("Claude Code 版本检查失败。");
        signal.throwIfAborted();
        await rename(extracted, target);
      } finally {
        await transport.close();
        await rm(stage, { recursive: true, force: true });
      }
    },
    { recoverDeadOwner: true }
  );
}
