import type { Attachment } from "../types.ts";

export type ReadAttachment = (file: Attachment, signal: AbortSignal, maxBytes?: number) => Promise<Blob>;
export type AttachedFile = File | Attachment;
export type Preview = { text: string } | { image: Blob };

const textExtension = /(?:\.(?:txt|md|markdown|mdx|rst|log|csv|tsv|jsonl?|jsonc|ya?ml|toml|ini|cfg|conf|[cm]?[jt]sx?|css|less|scss|vue|svelte|sql|sh|ps1|bat|py|rb|go|java|kt|swift|c|cpp|cs|h|hpp|rs|php|lua|dart|diff|patch)|^(?:README|LICENSE|Dockerfile|Makefile|\.gitignore))$/i;
const imageTypes: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const unsupported = "暂不支持预览此类文件";
const invalid = "附件已损坏或内容与格式不符";

function previewFormat(file: AttachedFile) {
  const mime = ("mime" in file ? file.mime : file.type).split(";")[0].trim().toLowerCase();
  const generic = !mime || mime === "application/octet-stream";
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (Object.hasOwn(imageTypes, extension)) {
    const type = imageTypes[extension];
    if (!generic && mime !== type) throw new Error(invalid);
    return type;
  }
  if (!textExtension.test(file.name)) throw new Error(unsupported);
  if (generic || /^text\/(?:plain|markdown|x-[\w.+-]+|css|csv|tab-separated-values|javascript|typescript|yaml)$/.test(mime) ||
    /^application\/(?:json|javascript|typescript|x-yaml|yaml|x-sh|x-python-code|sql|toml)$/.test(mime) ||
    (extension === "ts" && mime === "video/mp2t")) return "text";
  throw new Error(invalid);
}

// Check dimensions before giving the browser compressed image data. Only decode
// single-frame bitmaps with a matching signature and an explicit raster MIME.
function checkImage(bytes: Uint8Array, type: string) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const validSize = (width: number, height: number) => {
    if (!width || !height) throw new Error(invalid);
    if (Math.max(width, height) > 16384 || width * height > 24000000) throw new Error("图片尺寸过大，无法预览");
  };
  if (bytes.length < 24) throw new Error(invalid);
  if (type === "image/png" && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a && tag(12) === "IHDR") {
    validSize(data.getUint32(16), data.getUint32(20));
    for (let p = 8; p + 12 <= bytes.length; p += data.getUint32(p) + 12) {
      if (tag(p + 4) === "acTL") throw new Error("暂不支持预览动图");
      if (tag(p + 4) === "IEND") return;
    }
  }
  if (type === "image/jpeg" && data.getUint16(0) === 0xffd8) {
    for (let p = 2; p + 9 < bytes.length && bytes[p] === 0xff;) {
      const marker = bytes[++p];
      if (marker === 0xff) continue;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) return validSize(data.getUint16(p + 6), data.getUint16(p + 4));
      if (marker === 0xda || marker === 0xd9) break;
      p += 1 + data.getUint16(p + 1);
    }
  }
  if (type === "image/webp" && tag(0) === "RIFF" && tag(8) === "WEBP" && bytes.length >= 30) {
    for (let p = 12; p + 18 <= bytes.length;) {
      const chunk = tag(p);
      if (chunk === "ANIM" || (chunk === "VP8X" && (bytes[p + 8] & 2))) throw new Error("暂不支持预览动图");
      if (chunk === "VP8X") validSize((data.getUint32(p + 12, true) & 0xffffff) + 1,
        (data.getUint32(p + 14, true) >>> 8) + 1);
      if (chunk === "VP8 ") return validSize(data.getUint16(p + 14, true) & 0x3fff, data.getUint16(p + 16, true) & 0x3fff);
      if (chunk === "VP8L") {
        const packed = data.getUint32(p + 9, true);
        return validSize((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
      }
      const size = data.getUint32(p + 4, true);
      p += size + (size % 2) + 8;
    }
  }
  throw new Error(invalid);
}

export async function loadPreview(file: AttachedFile, signal: AbortSignal, read?: ReadAttachment): Promise<Preview> {
  const type = previewFormat(file);
  const limit = type === "text" ? 512 * 1024 : 8 * 1024 * 1024;
  const tooLarge = type === "text" ? "文本超过 512 KB，无法预览" : "图片超过 8 MB，无法预览";
  let blob: Blob;
  try {
    blob = file instanceof File ? file : await read!(file, signal, limit);
  } catch (error) {
    if (error instanceof RangeError) throw new Error(tooLarge);
    throw error;
  }
  signal.throwIfAborted();
  if (blob.size > limit) throw new Error(tooLarge);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  signal.throwIfAborted();
  if (type !== "text") {
    checkImage(bytes, type);
    return { image: blob.slice(0, blob.size, type) };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("仅支持预览 UTF-8 文本");
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) ||
    /^\s*<(?:!doctype\s+html|html\b|svg\b|script\b|\?xml\b)/i.test(text)) throw new Error(unsupported);
  return { text };
}
