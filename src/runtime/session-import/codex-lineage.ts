import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, open, opendir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { copyExplicitFile, fingerprintExplicitFile } from "../../storage/session-import-store.js";
import { CodexImportError, parseCodexChunks, type CodexSourceSnapshot } from "./codex-format.js";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { decodeCodexZstd, streamCodexZstd } from "./codex-zstd.js";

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
  maxLineBytes: number;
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
export type CapturedLineageObject = Omit<CodexLineageObject, "raw"> & {
  snapshotPath: string;
  rawBytes: number;
};
export interface CodexDiskLineage extends Pick<CodexLineageSnapshot, "lineage" | "revision"> {
  snapshotPath: string;
  parsed: CodexSourceSnapshot;
  records: CodexLineageRecord[];
  objects: CapturedLineageObject[];
}
export interface CapturedRollout {
  snapshotPath: string;
  sha256: string;
  bytes: number;
  parsed?: CodexSourceSnapshot;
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
  maxLineBytes: 16 * 1024 * 1024,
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
    maxLineBytes: safe(input?.maxLineBytes, "maxLineBytes", DEFAULTS.maxLineBytes),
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
  used: ByteUsage,
  snapshotPath: string,
  captured?: CapturedRollout
) {
  const encoding: CodexLineageEncoding = path.endsWith(".zst") ? "jsonl.zst" : "jsonl";
  const checkRaw = (size: number) => {
    checkBytes("physical source raw limit", size, lim.maxCompressedBytes);
    checkBytes("lineage raw limit", used.raw + size, lim.maxRawBytes);
    if (encoding === "jsonl") checkBytes("lineage decoded limit", used.decoded + size, lim.maxDecodedBytes);
  };
  // Check remaining budgets before allocation/I/O. The snapshot's own size and
  // identity checks also close growth/replacement races after this preflight.
  checkRaw(captured?.bytes ?? (await lstat(path)).size);
  const remainingDecoded = lim.maxDecodedBytes - used.decoded;
  if (remainingDecoded < 1)
    fail(
      "cap",
      `lineage decoded limit: actual at least ${used.decoded + 1} bytes exceeds allowed ${lim.maxDecodedBytes} bytes`
    );
  const raw = captured ?? {
    snapshotPath,
    ...(await copyExplicitFile(
      path,
      { kind: "file", path },
      Math.min(
        lim.maxCompressedBytes,
        lim.maxRawBytes - used.raw,
        ...(encoding === "jsonl" ? [remainingDecoded] : [])
      ),
      snapshotPath
    ))
  };
  checkRaw(raw.bytes);
  let parsed: CodexSourceSnapshot;
  try {
    parsed =
      captured?.parsed ??
      (await parseCodexChunks(
        encoding === "jsonl.zst"
          ? streamCodexZstd(raw.snapshotPath, remainingDecoded)
          : createReadStream(raw.snapshotPath),
        {
          maxBytes: remainingDecoded,
          maxLineBytes: lim.maxLineBytes,
          maxRecords: lim.maxRecords,
          selfContained: true
        }
      ));
  } catch (e) {
    if (String(e).includes("decoded byte limit exceeded"))
      fail(
        "cap",
        `lineage decoded limit: actual at least ${lim.maxDecodedBytes + 1} bytes exceeds allowed ${lim.maxDecodedBytes} bytes`
      );
    if (encoding === "jsonl.zst" && !(e instanceof CodexImportError))
      fail("decode", `unable to decode ${path}: ${String(e)}`);
    throw e;
  }
  if (parsed.firstBlankWithWhitespace !== undefined)
    fail("invalid-json", `invalid JSON at line ${parsed.firstBlankWithWhitespace}`);
  checkBytes("lineage decoded limit", used.decoded + parsed.byteLength, lim.maxDecodedBytes);
  used.raw += raw.bytes;
  used.decoded += parsed.byteLength;
  return { raw, parsed, encoding };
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
async function loadMeta(
  path: string,
  lim: CodexLineageLimits,
  used: ByteUsage,
  snapshotPath: string,
  captured?: CapturedRollout
) {
  await assertRegular(path);
  const o = await readObject(path, lim, used, snapshotPath, captured);
  const records: CodexLineageRecord[] = o.parsed.records.map(({ value, line, byteStart, byteEnd }) => {
    const ordinal = numberField(value, "ordinal", "rollout_ordinal");
    return {
      envelope: value,
      objectIndex: 0,
      line,
      byteStart,
      byteEnd,
      ...(ordinal === undefined ? {} : { ordinal })
    };
  });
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

function inputLimits(input: CodexLineageInput) {
  return limits({
    ...input.limits,
    ...(input.maxBytes === undefined
      ? {}
      : { maxCompressedBytes: input.maxBytes, maxDecodedBytes: input.maxBytes })
  });
}
async function lineagePaths(input: CodexLineageInput, lim: CodexLineageLimits) {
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
  return { source, root, byId };
}

function lineageRevision(
  objects: Array<Pick<CodexLineageObject, "rolloutId" | "sha256" | "includedByteEnd" | "includedOrdinalEnd">>
) {
  return createHash("sha256")
    .update(
      objects
        .map((o) => `${o.rolloutId}:${o.sha256}:${o.includedByteEnd}:${o.includedOrdinalEnd ?? ""}`)
        .join("\n")
    )
    .digest("hex");
}

export async function verifyCodexLineage(
  input: CodexLineageInput,
  objects: Array<
    Pick<
      CodexLineageObject,
      "rolloutId" | "sha256" | "includedByteEnd" | "includedOrdinalEnd" | "decodedBytes"
    >
  >,
  revision: string
): Promise<void> {
  const lim = inputLimits(input);
  const { source, byId } = await lineagePaths(input, lim);
  if (
    objects.at(-1)?.rolloutId !== idFromPath(source) ||
    lineageRevision(objects) !== revision ||
    new Set(objects.map((object) => object.rolloutId)).size !== objects.length
  )
    fail("changed-source", "Source lineage changed since preview; preview again");
  if (objects.length > lim.maxDepth) fail("cap", "lineage depth exceeded");
  let rawBytes = 0;
  let decodedBytes = 0;
  for (const object of objects) {
    const path = byId.get(object.rolloutId) ?? fail("missing", `missing source rollout ${object.rolloutId}`);
    const fingerprint = await fingerprintExplicitFile(path, { kind: "file", path }, lim.maxCompressedBytes);
    if (fingerprint.sha256 !== object.sha256)
      fail("changed-source", "Source lineage changed since preview; preview again");
    rawBytes += fingerprint.bytes;
    decodedBytes += object.decodedBytes;
    checkBytes("lineage raw limit", rawBytes, lim.maxRawBytes);
    checkBytes("lineage decoded limit", decodedBytes, lim.maxDecodedBytes);
  }
}

export async function acquireCodexLineageOnDisk(
  input: CodexLineageInput,
  directory: string,
  captured?: CapturedRollout
): Promise<CodexDiskLineage> {
  const lim = inputLimits(input);
  const { source, root, byId } = await lineagePaths(input, lim);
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
    const loaded = await loadMeta(
      path,
      lim,
      used,
      join(directory, `lineage-${chain.length}.raw`),
      path === source ? captured : undefined
    );
    if (path === source && input.expectedThreadId && loaded.threadId !== input.expectedThreadId)
      fail("owner", "rollout owner does not match expected thread");
    if (childCut && childCut.bytes > loaded.parsed.byteLength)
      fail("invalid-cut", "byte cutoff exceeds source");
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
  const objects: CapturedLineageObject[] = [];
  const records: CodexLineageRecord[] = [];
  for (let i = 0; i < chain.length; i++) {
    const item = chain[i]!;
    const cutoff = item.end;
    const decodedBytes = item.loaded.parsed.byteLength;
    const endByte = cutoff?.bytes ?? decodedBytes;
    if (endByte > decodedBytes) fail("invalid-cut", "byte cutoff exceeds decoded bytes");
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
      snapshotPath: item.loaded.raw.snapshotPath,
      rawBytes: item.loaded.raw.bytes,
      sha256: item.loaded.raw.sha256,
      encoding: item.loaded.encoding,
      decodedBytes,
      rolloutId: item.loaded.rolloutId,
      threadId: item.loaded.threadId!,
      includedByteEnd: maxByte,
      ...(cutoff ? { includedOrdinalEnd: cutoff.ordinal } : {})
    });
    for (const r of selected) records.push({ ...r, objectIndex: i });
    if (records.length > lim.maxRecords) fail("cap", "record limit exceeded");
    const current = await fingerprintExplicitFile(
      item.path,
      { kind: "file", path: item.path },
      lim.maxCompressedBytes
    );
    if (current.sha256 !== item.loaded.raw.sha256)
      fail("changed-source", `source changed during lineage acquisition: ${item.path}`);
  }
  const selectedLoaded = chain[chain.length - 1]!.loaded;
  const revision = lineageRevision(objects);
  const snapshotPath = join(directory, "flattened.jsonl");
  const hash = createHash("sha256");
  const flattened: CodexSourceSnapshot["records"] = [];
  let byteLength = 0;
  const output = await open(snapshotPath, "wx", 0o600);
  try {
    for (const [index, record] of records.entries()) {
      const line = JSON.stringify(record.envelope) + "\n";
      const lineBytes = Buffer.byteLength(line);
      const end = byteLength + lineBytes;
      checkBytes("flattened record limit", lineBytes - 1, lim.maxLineBytes);
      checkBytes("flattened snapshot limit", end, lim.maxDecodedBytes);
      flattened.push({
        id: `line:${index + 1}`,
        line: index + 1,
        byteStart: byteLength,
        byteEnd: end,
        value: record.envelope
      });
      hash.update(line);
      await output.writeFile(line);
      byteLength = end;
    }
    await output.sync();
  } finally {
    await output.close();
  }
  const lineageObjects = objects.map(({ rolloutId, threadId, includedByteEnd, includedOrdinalEnd }) => ({
    rolloutId,
    threadId,
    includedByteEnd,
    ...(includedOrdinalEnd === undefined ? {} : { includedOrdinalEnd })
  }));
  return {
    snapshotPath,
    parsed: {
      schemaVersion: 1,
      adapterVersion: "codex-legacy-strict-v1",
      sha256: hash.digest("hex"),
      byteLength,
      committedBytes: byteLength,
      omittedTailBytes: 0,
      selfContained: true,
      records: flattened
    },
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

/** Materialized compatibility API for consumers that explicitly request snapshot bytes. */
export async function acquireCodexLineage(input: CodexLineageInput): Promise<CodexLineageSnapshot> {
  const directory = await mkdtemp(join(tmpdir(), "codex-lineage-"));
  try {
    const disk = await acquireCodexLineageOnDisk(input, directory);
    const objects: CodexLineageObject[] = [];
    for (const { snapshotPath, rawBytes: _rawBytes, ...object } of disk.objects) {
      objects.push({ ...object, raw: await readFile(snapshotPath) });
    }
    return {
      raw: await readFile(disk.snapshotPath),
      selectedRaw: objects.at(-1)!.raw,
      selectedPath: resolve(input.sourcePath),
      threadId: disk.lineage.selectedThreadId,
      rolloutId: disk.lineage.selectedRolloutId,
      records: disk.records,
      objects,
      lineage: disk.lineage,
      revision: disk.revision
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export const resolveCodexLineage = acquireCodexLineage;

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
