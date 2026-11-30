import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { isIP } from "node:net";

import { publicOnlyLookup } from "~/server/mcp/oauth/metadataClient";
import {
  defaultResolveHost,
  isPrivateAddress,
  type ResolveHost,
} from "~/server/utils/privateAddress";

/**
 * Images on pages (D-0105): an agent adds one by file (base64) or by public
 * link, the app keeps the original format, and the page embeds the stored
 * copy as `![](url)`. PNG, JPEG, GIF and WebP only, recognised by their
 * bytes — never by a file name or a claimed type — up to 20 MB.
 */

export const MAX_PAGE_IMAGE_BYTES = 20 * 1024 * 1024;
/** How long a link fetch may take, start to last byte. */
export const IMAGE_FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;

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

/** One HTTP response as the fetcher needs it. Injectable so tests need no network. */
export interface ImageResponse {
  status: number;
  location?: string;
  contentLength?: number;
  body: Readable;
}
export type ImageRequest = (url: URL, signal: AbortSignal) => Promise<ImageResponse>;

/** GET through the public-only lookup, so the address connected to is the one checked. */
const defaultImageRequest: ImageRequest = (url, signal) =>
  new Promise((resolve, reject) => {
    const client = url.protocol === "http:" ? http : https;
    const request = client.get(
      url,
      { headers: { accept: "image/*" }, lookup: publicOnlyLookup(false), signal },
      (response) => {
        const length = Number(response.headers["content-length"]);
        resolve({
          status: response.statusCode ?? 0,
          location: response.headers.location,
          contentLength: Number.isFinite(length) ? length : undefined,
          body: response,
        });
      },
    );
    request.on("error", reject);
  });

/** Refuse anything but a public http(s) address; resolves the host and checks every answer. */
export async function assertPublicImageUrl(
  rawUrl: string,
  resolveHost: ResolveHost = defaultResolveHost,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new PageImageError("That is not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PageImageError("Image links must be http or https.");
  }
  if (url.username || url.password) {
    throw new PageImageError("Image links can't carry credentials.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const privateMessage = "That address is on a private or loopback network, which Exponential will not fetch.";
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new PageImageError(privateMessage);
    return url;
  }
  let addresses: string[];
  try {
    addresses = await resolveHost(host);
  } catch {
    throw new PageImageError(`Could not resolve ${host}.`);
  }
  if (addresses.length === 0) throw new PageImageError(`Could not resolve ${host}.`);
  if (addresses.some((address) => isPrivateAddress(address))) throw new PageImageError(privateMessage);
  return url;
}

/**
 * Fetch an image from a public link: http(s) only, never a private or
 * loopback address (checked before the request and again on every redirect,
 * and pinned at connect time), at most three redirects, 15 seconds and
 * 20 MB. Returns the bytes; the caller sniffs them.
 */
export async function fetchPublicImage(
  rawUrl: string,
  deps: { request?: ImageRequest; resolveHost?: ResolveHost; timeoutMs?: number } = {},
): Promise<Buffer> {
  const request = deps.request ?? defaultImageRequest;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? IMAGE_FETCH_TIMEOUT_MS);
  try {
    let url = await assertPublicImageUrl(rawUrl, deps.resolveHost);
    for (let hop = 0; ; hop++) {
      const response = await request(url, controller.signal);
      if (response.status >= 300 && response.status < 400 && response.location) {
        response.body.resume();
        if (hop >= MAX_REDIRECTS) throw new PageImageError("The image link redirects too many times.");
        url = await assertPublicImageUrl(new URL(response.location, url).toString(), deps.resolveHost);
        continue;
      }
      if (response.status !== 200) {
        response.body.resume();
        throw new PageImageError(`The image link answered ${response.status}.`);
      }
      if (response.contentLength !== undefined && response.contentLength > MAX_PAGE_IMAGE_BYTES) {
        response.body.destroy();
        throw tooLarge();
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of response.body as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > MAX_PAGE_IMAGE_BYTES) {
          response.body.destroy();
          throw tooLarge();
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
  } catch (error) {
    if (error instanceof PageImageError) throw error;
    if (controller.signal.aborted) throw new PageImageError("The image link took too long to answer.");
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPRIVATEADDRESS") {
      throw new PageImageError("That address is on a private or loopback network, which Exponential will not fetch.");
    }
    throw new PageImageError("Couldn't fetch the image link.");
  } finally {
    clearTimeout(timer);
  }
}
