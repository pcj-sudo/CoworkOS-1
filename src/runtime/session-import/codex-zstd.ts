import { zstdDecompressSync } from "node:zlib";

/** Decode every independent Zstandard frame, including seekable multi-frame rollouts.
 * Node's one-shot decoder can stop at frame one, so determine exact frame boundaries
 * from the standard frame/block headers and reject any unrecognized trailing bytes.
 * Skippable frames include the official seek table, and contain no decoded JSONL.
 */
export function decodeCodexZstd(input: Uint8Array, maximum: number): Buffer {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error("Invalid Zstd decode limit");
  const raw = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const chunks: Buffer[] = [];
  let offset = 0;
  let total = 0;
  let frames = 0;
  const requireBytes = (n: number) => {
    if (n < 0 || offset + n > raw.length) throw new Error("Truncated Zstd frame");
  };
  while (offset < raw.length) {
    requireBytes(4);
    const magic = raw.readUInt32LE(offset);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      requireBytes(8);
      const size = raw.readUInt32LE(offset + 4);
      requireBytes(8 + size);
      offset += 8 + size;
      continue;
    }
    if (magic !== 0xfd2fb528) throw new Error("Invalid or trailing Zstd frame bytes");
    const start = offset;
    offset += 4;
    requireBytes(1);
    const descriptor = raw[offset++];
    if (descriptor & 0x18) throw new Error("Reserved Zstd frame descriptor bits");
    const single = Boolean(descriptor & 0x20);
    const checksum = Boolean(descriptor & 0x04);
    const dictionaryBytes = [0, 1, 2, 4][descriptor & 3];
    const flag = descriptor >>> 6;
    const contentBytes = flag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][flag];
    const headerBytes = (single ? 0 : 1) + dictionaryBytes + contentBytes;
    requireBytes(headerBytes);
    offset += headerBytes;
    let last = false;
    while (!last) {
      requireBytes(3);
      const block = raw.readUIntLE(offset, 3);
      offset += 3;
      last = Boolean(block & 1);
      const kind = (block >>> 1) & 3;
      const size = block >>> 3;
      if (kind === 3) throw new Error("Reserved Zstd block type");
      const storedBytes = kind === 1 ? 1 : size;
      requireBytes(storedBytes);
      offset += storedBytes;
    }
    if (checksum) {
      requireBytes(4);
      offset += 4;
    }
    if (total >= maximum) throw new Error("Zstd total decoded byte limit exceeded");
    const decoded = Buffer.from(
      zstdDecompressSync(raw.subarray(start, offset), { maxOutputLength: maximum - total })
    );
    total += decoded.length;
    chunks.push(decoded);
    frames++;
  }
  if (!frames) throw new Error("No Zstd data frame");
  return Buffer.concat(chunks, total);
}
