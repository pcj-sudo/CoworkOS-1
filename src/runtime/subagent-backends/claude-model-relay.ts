import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { createHttpTransport } from "../http-transport.js";

export interface ClaudeModelConnection {
  root: string;
  apiKey: string;
  model: string;
}

export function claudeModelConnection(env: NodeJS.ProcessEnv): ClaudeModelConnection | undefined {
  const apiKey = env.COWORK_API_KEY?.trim();
  const model = env.COWORK_MODEL?.trim();
  if (!apiKey || !model || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(model)) return;
  try {
    const url = new URL(env.COWORK_API_BASE ?? "");
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash || url.search)
      return;
    return { root: url.href.replace(/\/+$/, "").replace(/\/v1$/, ""), apiKey, model };
  } catch {
    // Keep malformed connection values in the settings UI, away from the subprocess.
  }
}

export async function checkClaudeModelConnection(connection: ClaudeModelConnection, env: NodeJS.ProcessEnv) {
  const transport = createHttpTransport(env);
  try {
    const response = await transport.fetch(`${connection.root}/v1/models`, {
      headers: { authorization: `Bearer ${connection.apiKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(5_000)
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  } finally {
    await transport.close();
  }
}

function providerCredentials(connection: ClaudeModelConnection) {
  return { authorization: `Bearer ${connection.apiKey}`, "x-api-key": connection.apiKey };
}

/** Explicit setup test. No conversation, project context, or tools are sent. */
export async function testClaudeModelConnection(
  connection: ClaudeModelConnection,
  env: NodeJS.ProcessEnv,
  cancellation: AbortSignal
) {
  const transport = createHttpTransport(env);
  try {
    const response = await transport.fetch(`${connection.root}/v1/messages`, {
      method: "POST",
      headers: {
        ...providerCredentials(connection),
        "content-type": "application/json",
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: connection.model,
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "Reply OK." }]
      }),
      redirect: "error",
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(25_000)])
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false as const, status: response.status };
    }
    const body = await response.text();
    return {
      ok:
        /text\/event-stream/i.test(response.headers.get("content-type") ?? "") &&
        /"type"\s*:\s*"message_stop"/.test(body) &&
        !/"type"\s*:\s*"error"/.test(body),
      status: response.status
    };
  } finally {
    await transport.close();
  }
}

function jsonError(response: ServerResponse, status: number, type: string, message: string) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/** One delegation, one loopback token. The CLI never receives the Dev provider key. */
export async function startClaudeModelRelay(connection: ClaudeModelConnection, env: NodeJS.ProcessEnv) {
  const token = randomBytes(32).toString("hex");
  const authorization = Buffer.from(`Bearer ${token}`);
  const transport = createHttpTransport(env);
  const stopped = new AbortController();
  let url = "";
  async function forward(request: IncomingMessage, response: ServerResponse) {
    const credential = Buffer.from(request.headers.authorization ?? "");
    if (
      request.headers.host !== new URL(url).host ||
      request.headers.origin ||
      credential.length !== authorization.length ||
      !timingSafeEqual(credential, authorization)
    ) {
      jsonError(response, 401, "authentication_error", "Claude Code relay credentials were not accepted.");
      return;
    }
    const path = new URL(request.url ?? "/", url);
    const inference =
      request.method === "POST" && ["/v1/messages", "/v1/messages/count_tokens"].includes(path.pathname);
    if (
      path.origin !== url ||
      (!inference && !(request.method === "GET" && path.pathname === "/v1/models"))
    ) {
      jsonError(response, 404, "not_found_error", "This endpoint is unavailable on the Claude Code relay.");
      return;
    }

    const abort = new AbortController();
    const disconnect = () => abort.abort();
    response.once("close", disconnect);
    try {
      let body: string | undefined;
      if (inference) {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > 32 * 1024 * 1024) {
            response.setHeader("connection", "close");
            jsonError(
              response,
              413,
              "request_too_large",
              "Claude Code request exceeds the relay size limit."
            );
            return;
          }
          chunks.push(bytes);
        }
        try {
          const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
          body = JSON.stringify({ ...input, model: connection.model });
        } catch {
          jsonError(response, 400, "invalid_request_error", "Claude Code sent an invalid JSON request.");
          return;
        }
      }
      const headers = new Headers(providerCredentials(connection));
      for (const name of ["content-type", "anthropic-version", "anthropic-beta"]) {
        const value = request.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const upstream = await transport.fetch(`${connection.root}${path.pathname}${path.search}`, {
        method: request.method,
        body,
        headers,
        redirect: "error",
        signal: AbortSignal.any([stopped.signal, abort.signal])
      });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        jsonError(response, upstream.status, "api_error", `Dev model API returned HTTP ${upstream.status}.`);
        return;
      }
      response.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json"
      });
      if (upstream.body) await pipeline(upstream.body as ReadableStream<Uint8Array>, response);
      else response.end();
    } finally {
      response.off("close", disconnect);
    }
  }
  const server = createServer((request, response) => {
    void forward(request, response).catch(() => {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else jsonError(response, 502, "api_error", "Claude Code could not reach the Dev model API.");
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await transport.close();
    throw error;
  }
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    token,
    async close() {
      stopped.abort();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await Promise.all([closed, transport.close()]);
    }
  };
}
