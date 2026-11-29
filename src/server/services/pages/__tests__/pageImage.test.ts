/**
 * Image upload from a public link (D-0105): the fetcher refuses private and
 * loopback addresses (before the request and on every redirect), caps the
 * size at 20 MB, follows at most three redirects and gives up on a slow link.
 * The transport is injected, so no test touches the network.
 */
import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import {
  assertPublicImageUrl,
  fetchPublicImage,
  MAX_PAGE_IMAGE_BYTES,
  sniffImage,
  type ImageRequest,
} from "../pageImage";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const publicHost = async () => ["93.184.216.34"];

function respond(status: number, body: Buffer | Readable = Buffer.alloc(0), extra: { location?: string; contentLength?: number } = {}): ReturnType<ImageRequest> {
  return Promise.resolve({
    status,
    body: body instanceof Readable ? body : Readable.from([body]),
    ...extra,
  });
}

describe("assertPublicImageUrl", () => {
  it.each([
    "http://127.0.0.1/a.png",
    "http://10.0.0.5/a.png",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/a.png",
    "http://192.168.1.10/a.png",
  ])("refuses a private or loopback address: %s", async (url) => {
    await expect(assertPublicImageUrl(url, publicHost)).rejects.toThrow(/private or loopback/);
  });

  it("refuses a hostname that resolves to a private address", async () => {
    await expect(assertPublicImageUrl("https://intranet.example/a.png", async () => ["10.1.2.3"])).rejects.toThrow(
      /private or loopback/,
    );
  });

  it("refuses non-http schemes and credentials", async () => {
    await expect(assertPublicImageUrl("file:///etc/passwd", publicHost)).rejects.toThrow(/http or https/);
    await expect(assertPublicImageUrl("https://u:p@images.example/a.png", publicHost)).rejects.toThrow(/credentials/);
  });

  it("allows a public host", async () => {
    await expect(assertPublicImageUrl("https://images.example/a.png", publicHost)).resolves.toBeInstanceOf(URL);
  });
});

describe("fetchPublicImage", () => {
  it("returns the image's bytes as served", async () => {
    const bytes = await fetchPublicImage("https://images.example/a.png", {
      resolveHost: publicHost,
      request: () => respond(200, PNG),
    });
    expect(sniffImage(bytes)?.extension).toBe("png");
    expect(bytes.equals(PNG)).toBe(true);
  });

  it("follows a redirect to a public host", async () => {
    const seen: string[] = [];
    const request: ImageRequest = (url) => {
      seen.push(url.toString());
      return url.pathname === "/old.png" ? respond(301, Buffer.alloc(0), { location: "/new.png" }) : respond(200, PNG);
    };
    await fetchPublicImage("https://images.example/old.png", { resolveHost: publicHost, request });
    expect(seen).toEqual(["https://images.example/old.png", "https://images.example/new.png"]);
  });

  it("refuses a redirect to a private address", async () => {
    await expect(
      fetchPublicImage("https://images.example/a.png", {
        resolveHost: publicHost,
        request: () => respond(302, Buffer.alloc(0), { location: "http://127.0.0.1/admin" }),
      }),
    ).rejects.toThrow(/private or loopback/);
  });

  it("refuses more than three redirects", async () => {
    await expect(
      fetchPublicImage("https://images.example/a.png", {
        resolveHost: publicHost,
        request: () => respond(302, Buffer.alloc(0), { location: "/again.png" }),
      }),
    ).rejects.toThrow(/redirects too many times/);
  });

  it("refuses an image over 20 MB by its declared length", async () => {
    await expect(
      fetchPublicImage("https://images.example/a.png", {
        resolveHost: publicHost,
        request: () => respond(200, PNG, { contentLength: MAX_PAGE_IMAGE_BYTES + 1 }),
      }),
    ).rejects.toThrow(/20 MB/);
  });

  it("refuses an image over 20 MB that doesn't declare its length", async () => {
    const chunk = Buffer.alloc(1024 * 1024);
    const big = Readable.from((function* () {
      for (let i = 0; i < 21; i++) yield chunk;
    })());
    await expect(
      fetchPublicImage("https://images.example/a.png", { resolveHost: publicHost, request: () => respond(200, big) }),
    ).rejects.toThrow(/20 MB/);
  });

  it("reports a non-200 answer", async () => {
    await expect(
      fetchPublicImage("https://images.example/a.png", { resolveHost: publicHost, request: () => respond(404) }),
    ).rejects.toThrow(/answered 404/);
  });

  it("gives up on a link that takes too long", async () => {
    const request: ImageRequest = (_url, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    await expect(
      fetchPublicImage("https://images.example/a.png", { resolveHost: publicHost, request, timeoutMs: 20 }),
    ).rejects.toThrow(/took too long/);
  });
});
