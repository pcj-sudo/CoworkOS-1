import type { ImageContent } from "@earendil-works/pi-ai";
import { PNG } from "pngjs";
import { inspectImage } from "../../tools/image-data.js";
import { codexHash, isCodexObject } from "./codex-format.js";

export interface CodexToolOutputProjection {
  output: unknown;
  images: ImageContent[];
  unavailable: number[];
}

/** Only declared image blocks in a tool output array have media semantics.
 * Never inspect strings, nested arbitrary JSON, or external resources. */
export function projectCodexToolOutput(output: unknown): CodexToolOutputProjection {
  const images: ImageContent[] = [];
  const unavailable: number[] = [];
  if (!Array.isArray(output)) return { output, images, unavailable };
  const projected = output.map((block: unknown, index: number) => {
    if (!isCodexObject(block) || !["input_image", "image"].includes(String(block.type))) return block;
    const field = "image_url" in block ? "image_url" : "url";
    const value = block[field];
    const url = isCodexObject(value) ? value.url : value;
    const match =
      typeof url === "string"
        ? /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url)
        : null;
    if (match) {
      const bytes = Buffer.from(match[2], "base64");
      try {
        if (bytes.toString("base64") !== match[2]) throw new Error("Noncanonical base64");
        inspectImage(bytes, match[1]);
        if (match[1] === "image/png") PNG.sync.read(bytes, { checkCRC: true });
        const reference = {
          format: "codex-inline-image-reference-v1",
          output_block_index: index,
          image_block_index: images.length,
          mime_type: match[1],
          sha256: codexHash(bytes),
          byte_length: bytes.length,
          model_visibility: "attached Pi image block"
        };
        images.push({ type: "image", mimeType: match[1], data: match[2] });
        return { ...block, [field]: isCodexObject(value) ? { ...value, url: reference } : reference };
      } catch {
        // The complete unmodified source block stays visible below and in the archive.
      }
    }
    unavailable.push(index);
    return block;
  });
  return { output: projected, images, unavailable };
}
