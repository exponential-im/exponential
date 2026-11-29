/**
 * Images on pages (D-0105): an agent adds one by file (base64), the app keeps the original format, and the page embeds the stored
 * copy as `![](url)`. PNG, JPEG, GIF and WebP only, recognised by their
 * bytes — never by a file name or a claimed type — up to 20 MB.
 */

export const MAX_PAGE_IMAGE_BYTES = 20 * 1024 * 1024;

export interface SniffedImage {
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  extension: "png" | "jpg" | "gif" | "webp";
}

/** A refused image: the message is safe to show the caller. */
export class PageImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageImageError";
  }
}

const tooLarge = () => new PageImageError("Image too large: the limit is 20 MB.");

/** The image type its leading bytes say it is, or null. */
export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return { mimeType: "image/png", extension: "png" };
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) {
    return { mimeType: "image/gif", extension: "gif" };
  }
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    return { mimeType: "image/webp", extension: "webp" };
  }
  return null;
}

/** Sniff and size-check image bytes; throws `PageImageError` when refused. */
export function checkImageBytes(bytes: Buffer): SniffedImage {
  if (bytes.length > MAX_PAGE_IMAGE_BYTES) throw tooLarge();
  if (bytes.length === 0) throw new PageImageError("The image is empty.");
  const sniffed = sniffImage(bytes);
  if (!sniffed) {
    throw new PageImageError("Not a supported image: send a PNG, JPEG, GIF or WebP file.");
  }
  return sniffed;
}

/** Decode a base64 image (a `data:` URL prefix is allowed), refusing over 20 MB before decoding. */
export function decodeBase64Image(base64: string): Buffer {
  const payload = base64.replace(/^data:[^;,]*;base64,/, "").replace(/\s+/g, "");
  // Decoded size is 3/4 of the base64 length, less any padding.
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  if (Math.floor((payload.length * 3) / 4) - padding > MAX_PAGE_IMAGE_BYTES) throw tooLarge();
  return Buffer.from(payload, "base64");
}
