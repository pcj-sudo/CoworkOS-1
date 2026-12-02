import { closeSync, createReadStream, fstatSync, openSync, readSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress, zstdDecompressSync } from "node:zlib";

/** Frame boundaries matter because Node can stop after the first frame in an input chunk. */
function* dataFrames(length: number, read: (offset: number, bytes: number) => number) {
  let offset = 0;
  const requireBytes = (n: number) => {
    if (n < 0 || offset + n > length) throw new Error("Truncated Zstd frame");
  };
  while (offset < length) {
    requireBytes(4);
    const magic = read(offset, 4);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      requireBytes(8);
      const size = read(offset + 4, 4);
      requireBytes(8 + size);
      offset += 8 + size;
      continue;
    }
    if (magic !== 0xfd2fb528) throw new Error("Invalid or trailing Zstd frame bytes");
    const start = offset;
    offset += 4;
    requireBytes(1);
    const descriptor = read(offset++, 1);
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
      const block = read(offset, 3);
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
    yield { start, end: offset };
  }
}

export function decodeCodexZstd(input: Uint8Array, maximum: number): Buffer {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error("Invalid Zstd decode limit");
  const raw = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const chunks: Buffer[] = [];
  let total = 0;
  for (const { start, end } of dataFrames(raw.length, (offset, length) => raw.readUIntLE(offset, length))) {
    if (total >= maximum) throw new Error("Zstd total decoded byte limit exceeded");
    const decoded = Buffer.from(
      zstdDecompressSync(raw.subarray(start, end), { maxOutputLength: maximum - total })
    );
    total += decoded.length;
    chunks.push(decoded);
  }
  if (!chunks.length) throw new Error("No Zstd data frame");
  return Buffer.concat(chunks, total);
}

/** Read and decode a private compressed snapshot without creating a file-sized Buffer. */
export async function* streamCodexZstd(path: string, maximum: number): AsyncGenerator<Buffer> {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error("Invalid Zstd decode limit");
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const header = Buffer.allocUnsafe(128 * 1024);
    let bufferedAt = -1;
    let bufferedBytes = 0;
    let total = 0;
    let found = false;
    const read = (offset: number, length: number) => {
      if (bufferedAt < 0 || offset + length > bufferedAt + bufferedBytes) {
        bufferedAt = offset;
        bufferedBytes = readSync(fd, header, 0, header.length, offset);
        if (bufferedBytes < length) throw new Error("Truncated Zstd frame");
      }
      return header.readUIntLE(offset - bufferedAt, length);
    };
    for (const { start, end } of dataFrames(size, read)) {
      found = true;
      const source = createReadStream(path, { start, end: end - 1 });
      const decoded = createZstdDecompress();
      let failure: unknown;
      const finished = pipeline(source, decoded).catch((error) => {
        failure = error;
      });
      try {
        for await (const chunk of decoded) {
          total += chunk.length;
          if (total > maximum) throw new Error("Zstd total decoded byte limit exceeded");
          yield chunk as Buffer;
        }
        await finished;
        if (failure) throw failure;
      } finally {
        source.destroy();
        decoded.destroy();
        await finished;
      }
    }
    if (!found) throw new Error("No Zstd data frame");
  } finally {
    closeSync(fd);
  }
}
