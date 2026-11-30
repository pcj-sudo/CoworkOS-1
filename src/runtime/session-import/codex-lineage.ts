import { createHash } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { snapshotExplicitFile } from "../../storage/session-import-store.js";
import { parseCodexSnapshot } from "./codex-format.js";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { decodeCodexZstd } from "./codex-zstd.js";

export type CodexLineageEncoding = "jsonl" | "jsonl.zst";
export interface CodexLineageLimits {
  maxFiles: number;
  /** Raw bytes per physical object, including uncompressed JSONL. */
  maxCompressedBytes: number;
  /** Aggregate physical raw bytes, including bytes excluded by ancestry cutoffs. */
  maxRawBytes: number;
  /** Aggregate decoded bytes, including bytes excluded by ancestry cutoffs. */
  maxDecodedBytes: number;
  maxRecords: number;
  maxDepth: number;
}
export interface CodexLineageInput {
  sourcePath: string;
  /** Server-owned CODEX_HOME. Required when history_base is present. */
  codexRoot?: string;
  expectedThreadId?: string;
  /** Legacy override of per-object raw and aggregate decoded limits, not maxRawBytes. */
  maxBytes?: number;
  limits?: Partial<CodexLineageLimits>;
}
export interface CodexLineageRecord {
  envelope: Record<string, unknown>;
  objectIndex: number;
  line: number;
  byteStart: number;
  byteEnd: number;
  ordinal?: number;
}
export interface CodexLineageObject {
  path: string;
  raw: Buffer;
  sha256: string;
  encoding: CodexLineageEncoding;
  decodedBytes: number;
  rolloutId: string;
  threadId: string;
  includedByteEnd: number;
  includedOrdinalEnd?: number;
}
export interface CodexLineageSnapshot {
  /** Flattened valid envelope JSONL, preserving every selected session_meta and ordinal. */
  raw: Buffer;
  selectedRaw: Buffer;
  selectedPath: string;
  threadId: string;
  rolloutId: string;
  records: CodexLineageRecord[];
  objects: CodexLineageObject[];
  lineage: {
    selectedRolloutId: string;
    selectedThreadId: string;
    revision: string;
    objects: Array<{
      rolloutId: string;
      threadId: string;
      includedByteEnd: number;
      includedOrdinalEnd?: number;
    }>;
  };
  revision: string;
}
export class CodexLineageError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(`${code}: ${message}`);
    this.name = "CodexLineageError";
  }
}
const DEFAULTS: CodexLineageLimits = {
  maxFiles: 500,
  maxCompressedBytes: 64 * 1024 * 1024,
  maxRawBytes: 64 * 1024 * 1024,
  maxDecodedBytes: 128 * 1024 * 1024,
  maxRecords: 500_000,
  maxDepth: 64
};
const fail = (code: string, message: string): never => {
  throw new CodexLineageError(code, message);
};
const safe = (n: unknown, name: string, fallback: number): number =>
  n === undefined
    ? fallback
    : Number.isSafeInteger(n) && Number(n) > 0
      ? Number(n)
      : fail("cap", `${name} must be a positive safe integer`);
function limits(input?: Partial<CodexLineageLimits>): CodexLineageLimits {
  return {
    maxFiles: safe(input?.maxFiles, "maxFiles", DEFAULTS.maxFiles),
    maxCompressedBytes: safe(input?.maxCompressedBytes, "maxCompressedBytes", DEFAULTS.maxCompressedBytes),
    maxRawBytes: safe(input?.maxRawBytes, "maxRawBytes", DEFAULTS.maxRawBytes),
    maxDecodedBytes: safe(input?.maxDecodedBytes, "maxDecodedBytes", DEFAULTS.maxDecodedBytes),
    maxRecords: safe(input?.maxRecords, "maxRecords", DEFAULTS.maxRecords),
    maxDepth: safe(input?.maxDepth, "maxDepth", DEFAULTS.maxDepth)
  };
}
function inside(child: string, root: string): boolean {
  const r = relative(root, child);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}
function idFromPath(path: string): string {
  const n = path.split(/[\\/]/).pop() ?? "";
  const uuid = n.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\.jsonl(?:\.zst)?)$/i
  );
  return uuid?.[1] ?? n.replace(/\.jsonl(?:\.zst)?$/, "");
}
function payloadOf(v: Record<string, unknown>): Record<string, unknown> {
  return v.payload && typeof v.payload === "object" && !Array.isArray(v.payload)
    ? (v.payload as Record<string, unknown>)
    : v;
}
function metadata(v: Record<string, unknown>): Record<string, unknown> | undefined {
  return String(v.type ?? "") === "session_meta" ? v : undefined;
}
function metaId(v: Record<string, unknown>): string | undefined {
  const p = payloadOf(v);
  const id = p.id ?? p.thread_id ?? p.threadId;
  return typeof id === "string" ? id : undefined;
}
function historyBase(v: Record<string, unknown>): Record<string, unknown> | undefined {
  const p = payloadOf(v);
  return p.history_base && typeof p.history_base === "object" && !Array.isArray(p.history_base)
    ? (p.history_base as Record<string, unknown>)
    : undefined;
}
function numberField(v: Record<string, unknown>, ...names: string[]): number | undefined {
  for (const n of names) {
    const x = v[n];
    if (typeof x === "number" && Number.isSafeInteger(x) && x >= 0) return x;
  }
  return undefined;
}
function parseLines(decoded: Buffer, objectIndex: number, lim: CodexLineageLimits): CodexLineageRecord[] {
  // Share strict UTF-8, JSON-number and nesting validation with the legacy reader.
  parseCodexSnapshot(decoded, {
    maxBytes: lim.maxDecodedBytes,
    maxRecords: lim.maxRecords,
    selfContained: true
  });
  const out: CodexLineageRecord[] = [];
  let start = 0;
  let line = 0;
  while (start < decoded.length) {
    const nl = decoded.indexOf(10, start);
    const end = nl < 0 ? decoded.length : nl + 1;
    const bodyEnd = nl < 0 ? end : nl;
    if (bodyEnd === start) {
      start = end;
      line++;
      continue;
    }
    if (end - start > 16 * 1024 * 1024) fail("cap", "line exceeds maximum size");
    let value: unknown;
    try {
      value = JSON.parse(decoded.subarray(start, bodyEnd).toString("utf8"));
    } catch {
      fail("invalid-json", `invalid JSON at line ${line + 1}`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      fail("invalid-json", `JSONL line ${line + 1} is not an object`);
    const v = value as Record<string, unknown>;
    const ordinal = numberField(v, "ordinal", "rollout_ordinal");
    out.push({
      envelope: v,
      objectIndex,
      line: line + 1,
      byteStart: start,
      byteEnd: end,
      ...(ordinal === undefined ? {} : { ordinal })
    });
    if (out.length > lim.maxRecords) fail("cap", "record limit exceeded");
    start = end;
    line++;
  }
  return out;
}
interface ByteUsage {
  raw: number;
  decoded: number;
}
function checkBytes(kind: string, actual: number, allowed: number): void {
  if (actual > allowed) fail("cap", `${kind}: actual ${actual} bytes exceeds allowed ${allowed} bytes`);
}
async function readObject(
  path: string,
  lim: CodexLineageLimits,
  used: ByteUsage
): Promise<{ raw: Buffer; decoded: Buffer; encoding: CodexLineageEncoding }> {
  const encoding: CodexLineageEncoding = path.endsWith(".zst") ? "jsonl.zst" : "jsonl";
  const checkRaw = (size: number) => {
    checkBytes("physical source raw limit", size, lim.maxCompressedBytes);
    checkBytes("lineage raw limit", used.raw + size, lim.maxRawBytes);
    if (encoding === "jsonl") checkBytes("lineage decoded limit", used.decoded + size, lim.maxDecodedBytes);
  };
  // Check remaining budgets before allocation/I/O. The snapshot's own size and
  // identity checks also close growth/replacement races after this preflight.
  checkRaw((await lstat(path)).size);
  const remainingDecoded = lim.maxDecodedBytes - used.decoded;
  if (remainingDecoded < 1)
    fail(
      "cap",
      `lineage decoded limit: actual at least ${used.decoded + 1} bytes exceeds allowed ${lim.maxDecodedBytes} bytes`
    );
  const raw = await snapshotExplicitFile(
    path,
    { kind: "file", path },
    Math.min(
      lim.maxCompressedBytes,
      lim.maxRawBytes - used.raw,
      ...(encoding === "jsonl" ? [remainingDecoded] : [])
    )
  );
  checkRaw(raw.length);
  let decoded: Buffer = raw;
  try {
    decoded = encoding === "jsonl.zst" ? decodeCodexZstd(raw, remainingDecoded) : raw;
  } catch (e) {
    if (
      (e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ||
      String(e).includes("decoded byte limit exceeded")
    )
      fail(
        "cap",
        `lineage decoded limit: actual at least ${lim.maxDecodedBytes + 1} bytes exceeds allowed ${lim.maxDecodedBytes} bytes`
      );
    fail("decode", `unable to decode ${path}: ${String(e)}`);
  }
  checkBytes("lineage decoded limit", used.decoded + decoded.length, lim.maxDecodedBytes);
  used.raw += raw.length;
  used.decoded += decoded.length;
  return { raw, decoded, encoding };
}
async function assertRegular(path: string): Promise<void> {
  const s = await lstat(path);
  if (!s.isFile() || (await realpath(path)) !== path)
    fail("symlink", `source must be a canonical regular file: ${path}`);
}
async function scan(root: string, lim: CodexLineageLimits): Promise<string[]> {
  const out: string[] = [];
  let visited = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > lim.maxDepth) fail("cap", "source directory depth exceeded");
    const directory = await opendir(dir);
    for await (const e of directory) {
      if (++visited > Math.max(1000, lim.maxFiles * 32)) fail("cap", "source directory entry limit exceeded");
      const p = resolve(dir, e.name);
      if (e.isSymbolicLink()) fail("symlink", `symlink in source root: ${p}`);
      if (e.isDirectory() && /^(?:\d{1,4}|\d{4}-\d{2}-\d{2}|[0-9a-f]{8}-[0-9a-f-]{27,})$/i.test(e.name)) {
        await walk(p, depth + 1);
        continue;
      }
      if (!e.isFile() || !/\.jsonl(?:\.zst)?$/.test(e.name)) continue;
      out.push(p);
      if (out.length > lim.maxFiles) fail("cap", "source file limit exceeded");
    }
  };
  for (const dir of ["sessions", "archived_sessions"]) {
    const d = resolve(root, dir);
    let s;
    try {
      s = await lstat(d);
    } catch {
      continue;
    }
    if (s.isSymbolicLink()) fail("symlink", `source directory is symlink: ${d}`);
    if (s.isDirectory()) await walk(d, 0);
  }
  return out;
}
async function loadMeta(path: string, lim: CodexLineageLimits, used: ByteUsage) {
  await assertRegular(path);
  const o = await readObject(path, lim, used);
  const records = parseLines(o.decoded, 0, lim);
  const first = records[0]?.envelope;
  if (!first || !metadata(first)) fail("invalid-meta", `missing session_meta: ${path}`);
  const threadId = metaId(first);
  if (!threadId) fail("invalid-meta", `session_meta has no immutable rollout owner: ${path}`);
  return { ...o, records, first, threadId, rolloutId: idFromPath(path) };
}
function cut(base: Record<string, unknown>, path: string): { id: string; ordinal: number; bytes: number } {
  const idValue = base.thread_id ?? base.rollout_id ?? base.threadId;
  const ordinalValue = base.end_ordinal_exclusive;
  const bytesValue = base.end_byte_offset;
  if (
    typeof idValue !== "string" ||
    typeof ordinalValue !== "number" ||
    !Number.isSafeInteger(ordinalValue) ||
    ordinalValue <= 0 ||
    typeof bytesValue !== "number" ||
    !Number.isSafeInteger(bytesValue) ||
    bytesValue <= 0
  )
    fail("invalid-cut", `invalid history_base in ${path}`);
  return { id: idValue as string, ordinal: ordinalValue as number, bytes: bytesValue as number };
}

export async function resolveCodexLineage(input: CodexLineageInput): Promise<CodexLineageSnapshot> {
  const lim = limits({
    ...input.limits,
    ...(input.maxBytes === undefined
      ? {}
      : { maxCompressedBytes: input.maxBytes, maxDecodedBytes: input.maxBytes })
  });
  if (
    !isAbsolute(input.sourcePath) ||
    input.sourcePath.includes("\0") ||
    (input.codexRoot !== undefined && !isAbsolute(input.codexRoot))
  )
    fail("path", "source scope must be absolute");
  const source = resolve(input.sourcePath);
  const root = input.codexRoot ? resolve(input.codexRoot) : undefined;
  if (root && !inside(source, root)) fail("path", "sourcePath is outside codexRoot");
  if (root) {
    const s = await lstat(root);
    if (!s.isDirectory() || (await realpath(root)) !== root)
      fail("path", "codexRoot must be a canonical directory");
  }
  const candidates = root ? await scan(root, lim) : [source];
  if (root && !candidates.includes(source)) {
    const sessionsRoot = resolve(root, "sessions");
    const archivedRoot = resolve(root, "archived_sessions");
    if (!inside(source, sessionsRoot) && !inside(source, archivedRoot))
      fail("path", "sourcePath is not a known sessions path");
    await assertRegular(source);
    candidates.push(source);
  }
  const byId = new Map<string, string>();
  for (const p of candidates) {
    const id = idFromPath(p);
    if (byId.has(id) && byId.get(id) !== p) fail("ambiguous", `duplicate rollout ID ${id}`);
    byId.set(id, p);
  }
  const chain: Array<{
    path: string;
    loaded: Awaited<ReturnType<typeof loadMeta>>;
    end?: { ordinal: number; bytes: number };
  }> = [];
  const seen = new Set<string>();
  let path = source;
  let childCut: { ordinal: number; bytes: number } | undefined;
  const used: ByteUsage = { raw: 0, decoded: 0 };
  while (true) {
    if (chain.length >= lim.maxDepth) fail("cap", "lineage depth exceeded");
    if (seen.has(idFromPath(path))) fail("cycle", "history lineage cycle");
    seen.add(idFromPath(path));
    const loaded = await loadMeta(path, lim, used);
    if (path === source && input.expectedThreadId && loaded.threadId !== input.expectedThreadId)
      fail("owner", "rollout owner does not match expected thread");
    if (childCut && childCut.bytes > loaded.decoded.length) fail("invalid-cut", "byte cutoff exceeds source");
    chain.unshift({ path, loaded, end: childCut });
    const base = historyBase(loaded.first);
    const firstOrdinal = loaded.records[0]?.ordinal;
    if (!base) {
      if (firstOrdinal !== 0)
        fail("invalid-ordinal", "self-contained paginated history must start with metadata ordinal zero");
      break;
    }
    if (firstOrdinal !== base.end_ordinal_exclusive)
      fail("invalid-ordinal", "local metadata ordinal must match the inherited exclusive boundary");
    if (!root) fail("missing", "history_base requires codexRoot");
    const c = cut(base, path);
    if (c.id === idFromPath(path)) fail("cycle", "history_base self-reference");
    path = byId.get(c.id) ?? fail("missing", `missing source rollout ${c.id}`);
    childCut = { ordinal: c.ordinal, bytes: c.bytes };
  }
  const objects: CodexLineageObject[] = [];
  const records: CodexLineageRecord[] = [];
  let allDecoded = 0;
  for (let i = 0; i < chain.length; i++) {
    const item = chain[i]!;
    const cutoff = item.end;
    const decoded = item.loaded.decoded;
    const endByte = cutoff?.bytes ?? decoded.length;
    if (endByte > decoded.length) fail("invalid-cut", "byte cutoff exceeds decoded bytes");
    if (cutoff && !item.loaded.records.some((record) => record.byteEnd === endByte))
      fail("invalid-cut", "byte cutoff must be an exact committed record boundary");
    const selected = item.loaded.records.filter((record) => record.byteEnd <= endByte);
    if (cutoff && selected.some((record) => record.ordinal === undefined || record.ordinal >= cutoff.ordinal))
      fail("invalid-cut", "ordinal and byte cutoffs disagree");
    let previous: number | undefined;
    for (const record of selected) {
      if (record.ordinal === undefined || (previous !== undefined && record.ordinal !== previous + 1))
        fail("invalid-ordinal", "paginated records must have ordered safe ordinals");
      previous = record.ordinal;
    }
    if (cutoff && previous !== cutoff.ordinal - 1)
      fail("invalid-cut", "ordinal cutoff must follow the final included record");
    const maxByte = selected.length ? selected[selected.length - 1].byteEnd : 0;
    objects.push({
      path: item.path,
      raw: item.loaded.raw,
      sha256: createHash("sha256").update(item.loaded.raw).digest("hex"),
      encoding: item.loaded.encoding,
      decodedBytes: decoded.length,
      rolloutId: item.loaded.rolloutId,
      threadId: item.loaded.threadId!,
      includedByteEnd: maxByte,
      ...(cutoff ? { includedOrdinalEnd: cutoff.ordinal } : {})
    });
    for (const r of selected) records.push({ ...r, objectIndex: i });
    allDecoded += decoded.length;
    const current = await snapshotExplicitFile(
      item.path,
      { kind: "file", path: item.path },
      item.loaded.raw.length
    );
    if (!current.equals(item.loaded.raw))
      fail("changed-source", `source changed during lineage acquisition: ${item.path}`);
  }
  const selectedLoaded = chain[chain.length - 1]!.loaded;
  const revision = createHash("sha256")
    .update(
      objects
        .map((o) => `${o.rolloutId}:${o.sha256}:${o.includedByteEnd}:${o.includedOrdinalEnd ?? ""}`)
        .join("\n")
    )
    .digest("hex");
  const flattened = Buffer.from(
    records.map((r) => JSON.stringify(r.envelope)).join("\n") + (records.length ? "\n" : ""),
    "utf8"
  );
  const lineageObjects = objects.map(({ rolloutId, threadId, includedByteEnd, includedOrdinalEnd }) => ({
    rolloutId,
    threadId,
    includedByteEnd,
    ...(includedOrdinalEnd === undefined ? {} : { includedOrdinalEnd })
  }));
  return {
    raw: flattened,
    selectedRaw: selectedLoaded.raw,
    selectedPath: source,
    threadId: selectedLoaded.threadId!,
    rolloutId: selectedLoaded.rolloutId!,
    records,
    objects,
    lineage: {
      selectedRolloutId: selectedLoaded.rolloutId!,
      selectedThreadId: selectedLoaded.threadId!,
      revision,
      objects: lineageObjects
    },
    revision
  };
}

/** Compatibility name used by import service integration. */
export async function acquireCodexLineage(input: CodexLineageInput): Promise<CodexLineageSnapshot> {
  return resolveCodexLineage(input);
}

export function decodeCodexRollout(
  raw: Uint8Array,
  encoding: CodexLineageEncoding,
  maxDecodedBytes = DEFAULTS.maxDecodedBytes
): Buffer {
  if (!Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes <= 0) fail("cap", "invalid decode limit");
  try {
    const out = encoding === "jsonl.zst" ? decodeCodexZstd(raw, maxDecodedBytes) : Buffer.from(raw);
    if (out.length > maxDecodedBytes) fail("cap", "decoded source exceeds limit");
    return out;
  } catch (e) {
    if (e instanceof CodexLineageError) throw e;
    throw new CodexLineageError("decode", String(e));
  }
}
