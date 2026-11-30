import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

export interface TitleBudget {
  decoded: number;
  input: number;
}
export interface TitleReadResult {
  rows: Record<string, unknown>[];
  /** False on scan-budget exhaustion: retry on a subsequent refresh. */
  cacheable: boolean;
  /** Probe stopped at a completed header because the current index supplied its title. */
  metadataOnly?: boolean;
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
export function userTitle(row: Record<string, unknown>): string | undefined {
  const payload = object(row.payload) ? row.payload : undefined;
  let value: unknown;
  if (row.type === "event_msg" && payload?.type === "user_message") value = payload.message;
  if (
    row.type === "response_item" &&
    payload?.type === "message" &&
    payload.role === "user" &&
    Array.isArray(payload.content)
  )
    value = payload.content
      .filter(object)
      .filter((part) => part.type === "input_text" || part.type === "text")
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join(" ");
  if (typeof value !== "string") return undefined;
  // Codex injects this entire bootstrap record as role=user. Only exclude a
  // whole canonical wrapper; a real prompt mentioning the tag remains a title.
  const trimmed = value.trim();
  const opening = "<environment_context>",
    closing = "</environment_context>";
  if (trimmed.startsWith(opening) && trimmed.endsWith(closing)) {
    const inside = trimmed.slice(opening.length, -closing.length);
    if (!inside.includes(opening) && !inside.includes(closing)) return undefined;
  }
  return (
    value
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200) || undefined
  );
}

/** Bounded, read-only title probe. Retains only metadata and the first usable user row. */
export async function readCodexTitle(
  path: string,
  cap: number,
  budget: TitleBudget,
  indexedTitle?: (meta: Record<string, unknown>) => boolean
): Promise<TitleReadResult> {
  const decodedCap = Math.min(cap, budget.decoded);
  const inputCap = Math.min(cap, budget.input);
  // Zstd emits chunks even when a consumer stops mid-frame. Reserve the entire
  // output chunk before decoding, so actual work never exceeds the budget.
  const chunkSize = 1024;
  const compressed = path.endsWith(".zst");
  if (decodedCap < (compressed ? 3 * chunkSize : 1) || inputCap < 1)
    return { rows: [], cacheable: decodedCap === cap && inputCap === cap };
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const rows: Record<string, unknown>[] = [];
  let decoded = 0,
    inputBytes = 0,
    carry: Buffer[] = [],
    stopped = false;
  let firstRecord = true,
    metadataOnly = false;
  // Account conservatively for output already queued by the native stream when
  // it is destroyed. Its high water mark and chunk size are both one KiB.
  const outputReserve = compressed ? 2 * chunkSize : 0;
  budget.decoded -= outputReserve;
  const outputCap = decodedCap - outputReserve;
  const line = (bytes: Buffer) => {
    try {
      const row: unknown = JSON.parse(bytes.toString("utf8"));
      if (!object(row)) return;
      const isFirst = firstRecord;
      firstRecord = false;
      if (row.type === "session_meta" && isFirst) {
        const meta = object(row.payload) ? row.payload : undefined;
        const summary: Record<string, unknown> = {};
        for (const key of [
          "id",
          "cwd",
          "timestamp",
          "title",
          "thread_name",
          "history_mode",
          "history_base",
          "forked_from_id",
          "forked_from",
          "subagent_history_start_ordinal"
        ]) {
          const value = meta?.[key];
          if (value === undefined || value === null) continue;
          // Identity/display fields are strings, never retained malformed objects.
          if (["id", "cwd", "timestamp", "title", "thread_name"].includes(key) && typeof value !== "string")
            continue;
          // Presence is sufficient for lineage classification; don't retain the base.
          summary[key] = [
            "history_base",
            "forked_from_id",
            "forked_from",
            "subagent_history_start_ordinal"
          ].includes(key)
            ? true
            : typeof value === "string"
              ? key === "title" || key === "thread_name"
                ? value
                    .replace(/[\u0000-\u001f\u007f]/g, " ")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 200)
                : value.slice(0, key === "cwd" ? 32769 : 201)
              : typeof value === "number" || typeof value === "boolean"
                ? value
                : true;
        }
        rows.push({
          type: "session_meta",
          payload: summary,
          timestamp: typeof row.timestamp === "string" ? row.timestamp.slice(0, 81) : undefined
        });
        if (summary.title || summary.thread_name) stopped = true;
        else if (indexedTitle?.(summary)) {
          stopped = true;
          metadataOnly = true;
        }
      } else if (userTitle(row)) {
        rows.push({ type: "event_msg", payload: { type: "user_message", message: userTitle(row) } });
        stopped = true;
      }
      if ("ordinal" in row && !rows.some((entry) => "ordinal" in entry)) rows.push({ ordinal: true });
    } catch {
      /* Incomplete or damaged rows are not titles. */
    }
  };
  const consume = (bytes: Buffer) => {
    decoded += bytes.length;
    budget.decoded -= bytes.length;
    let start = 0;
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
      carry.push(Buffer.from(bytes.subarray(start, end)));
      line(Buffer.concat(carry));
      carry = [];
      start = end + 1;
      if (stopped) break;
    }
    if (!stopped && start < bytes.length) carry.push(Buffer.from(bytes.subarray(start)));
  };
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Not a regular Codex title source");
    if (!compressed) {
      const buffer = Buffer.alloc(Math.min(16 * 1024, decodedCap, inputCap));
      while (!stopped && decoded < decodedCap && inputBytes < inputCap) {
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.length, decodedCap - decoded, inputCap - inputBytes),
          inputBytes
        );
        if (!bytesRead) break;
        inputBytes += bytesRead;
        budget.input -= bytesRead;
        consume(buffer.subarray(0, bytesRead));
      }
    } else {
      // Input is independently capped; no full-history decompression or ancestry
      // traversal. Explicit frame advancement supports Node's single-frame API.
      let offset = 0;
      while (!stopped && offset < info.size && inputBytes < inputCap && decoded + chunkSize <= outputCap) {
        async function* chunks() {
          let position = offset;
          while (position < info.size && inputBytes < inputCap) {
            const buffer = Buffer.alloc(Math.min(4096, info.size - position, inputCap - inputBytes));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (!bytesRead) break;
            inputBytes += bytesRead;
            budget.input -= bytesRead;
            position += bytesRead;
            yield buffer.subarray(0, bytesRead);
          }
        }
        const source = Readable.from(chunks(), { highWaterMark: 1 });
        const decoderOptions = {
          chunkSize,
          readableHighWaterMark: chunkSize,
          writableHighWaterMark: chunkSize
        };
        const decoder = createZstdDecompress(decoderOptions);
        source.on("error", (error) => decoder.destroy(error));
        source.pipe(decoder);
        try {
          // Pause after every bounded output chunk; reserve queued native output.
          for await (const chunk of decoder) {
            const bytes = Buffer.from(chunk);
            if (bytes.length > outputCap - decoded) throw new Error("Codex title output budget exceeded");
            consume(bytes);
            if (stopped || decoded + 2 * chunkSize > outputCap) break;
          }
          const consumed = decoder.bytesWritten;
          if (!consumed) throw new Error("Zstd title frame made no progress");
          offset += consumed;
        } catch (error) {
          if (!(inputBytes >= inputCap && (error as NodeJS.ErrnoException).code === "Z_BUF_ERROR"))
            throw error;
        } finally {
          source.destroy();
          decoder.destroy();
          await finished(source, { cleanup: true }).catch(() => undefined);
        }
        if (decoded + 2 * chunkSize > outputCap) break;
      }
    }
    if (!stopped && inputBytes >= info.size && decoded < decodedCap && carry.length)
      line(Buffer.concat(carry));
    return { rows, cacheable: stopped || (decodedCap === cap && inputCap === cap), metadataOnly };
  } finally {
    await handle.close();
  }
}
