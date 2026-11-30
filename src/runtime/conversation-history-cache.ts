import { open } from "node:fs/promises";
import { resolve } from "node:path";

type RecordValue = Record<string, unknown>;
interface Entry {
  identity: string;
  size: number;
  mtime: number;
  ctime: number;
  tail: Buffer;
  guard: Buffer;
  complete: RecordValue[];
  records: RecordValue[];
  weight: number;
}

/** Shared, bounded JSONL cache. Only an unterminated last line is reparsed on
 * append; its bytes (not decoded text) survive split UTF-8 writes. Callers must
 * treat returned records as immutable. Eviction never truncates returned data. */
export class ConversationHistoryFileCache {
  private entries = new Map<string, Entry>();
  private pending = new Map<string, Promise<RecordValue[]>>();
  private weight = 0;
  readonly stats = { bytesRead: 0, hits: 0, incrementalReads: 0, fullReads: 0 };

  constructor(
    private readonly maxBytes = 384 * 1024 * 1024,
    private readonly maxFiles = 128
  ) {}

  get size(): number {
    return this.entries.size;
  }

  read(path: string): Promise<RecordValue[]> {
    path = resolve(path);
    const pending = this.pending.get(path);
    if (pending) return pending;
    const operation = this.load(path).finally(() => this.pending.delete(path));
    this.pending.set(path, operation);
    return operation;
  }

  private remove(path: string): void {
    const old = this.entries.get(path);
    if (old) this.weight -= old.weight;
    this.entries.delete(path);
  }

  private async load(path: string): Promise<RecordValue[]> {
    const file = await open(path, "r").catch(() => undefined);
    if (!file) {
      this.remove(path);
      return [];
    }
    try {
      const stat = await file.stat();
      const identity = `${stat.dev}:${stat.ino}`;
      const old = this.entries.get(path);
      if (
        old &&
        old.identity === identity &&
        old.size === stat.size &&
        old.mtime === stat.mtimeMs &&
        old.ctime === stat.ctimeMs
      ) {
        this.entries.delete(path);
        this.entries.set(path, old);
        this.stats.hits++;
        return old.records;
      }
      const read = async (offset: number, length: number): Promise<Buffer> => {
        const buffer = Buffer.alloc(length);
        let total = 0;
        while (total < length) {
          const { bytesRead } = await file.read(buffer, total, length - total, offset + total);
          if (!bytesRead) break;
          total += bytesRead;
        }
        this.stats.bytesRead += total;
        return buffer.subarray(0, total);
      };
      let append = !!old && old.identity === identity && stat.size > old.size;
      // Detect common truncate-and-regrow/rewrite cases, even if the new file
      // is already longer than our previous snapshot by the next request.
      if (append && old) {
        const guard = await read(old.size - old.guard.length, old.guard.length);
        append = guard.equals(old.guard);
      }
      const offset = append && old ? old.size : 0;
      const bytes = await read(offset, stat.size - offset);
      if (append) this.stats.incrementalReads++;
      else this.stats.fullReads++;
      const prefix = append && old ? old.tail : Buffer.alloc(0);
      const data = prefix.length ? Buffer.concat([prefix, bytes]) : bytes;
      const complete = append && old ? old.complete.slice() : [];
      let start = 0;
      for (let index = 0; index < data.length; index++) {
        if (data[index] !== 10) continue;
        const value = parse(data.subarray(start, index));
        if (value) complete.push(value);
        start = index + 1;
      }
      const tail = Buffer.from(data.subarray(start));
      const trailing = parse(tail);
      const records = trailing ? [...complete, trailing] : complete;
      const size = offset + bytes.length;
      const guardLength = Math.min(size, 256);
      const guard =
        bytes.length >= guardLength
          ? Buffer.from(bytes.subarray(bytes.length - guardLength))
          : Buffer.from(Buffer.concat([old?.guard ?? Buffer.alloc(0), bytes]).subarray(-guardLength));
      const entry: Entry = {
        identity,
        size,
        mtime: stat.mtimeMs,
        ctime: stat.ctimeMs,
        tail,
        guard,
        complete,
        records,
        // Bound retained decoded data plus record/array overhead, not just disk bytes.
        weight: size * 2 + records.length * 128 + tail.length
      };
      this.remove(path);
      if (entry.weight <= this.maxBytes && this.maxFiles > 0) {
        this.entries.set(path, entry);
        this.weight += entry.weight;
        while (this.weight > this.maxBytes || this.entries.size > this.maxFiles) {
          const oldest = this.entries.keys().next().value;
          if (oldest === undefined) break;
          this.remove(oldest);
        }
      }
      return records;
    } catch {
      // Historical replay treated missing/unreadable run logs as empty. Never
      // serve a stale entry if the file disappears or a read fails mid-flight.
      this.remove(path);
      return [];
    } finally {
      await file.close();
    }
  }
}

function parse(line: Buffer): RecordValue | undefined {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    return value && typeof value === "object" ? (value as RecordValue) : undefined;
  } catch {
    return undefined;
  }
}

export const conversationHistoryFileCache = new ConversationHistoryFileCache();
