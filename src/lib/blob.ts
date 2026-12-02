import { type PutBlobResult } from '@vercel/blob';
import { del, list, put } from '@vercel/blob';

export async function uploadToBlob(
  base64Data: string,
  filename: string,
  contentType = "image/png",
): Promise<PutBlobResult> {
  const buffer = Buffer.from(base64Data, "base64");
  const blob = await put(filename, buffer, { access: "public", contentType });
  return blob;
}

/** Upload raw bytes with an explicit content type. */
export async function uploadBufferToBlob(
  buffer: Buffer,
  filename: string,
  contentType: string,
  options: { addRandomSuffix?: boolean } = {},
): Promise<PutBlobResult> {
  return put(filename, buffer, { access: "public", contentType, ...options });
}

/** The URL of the blob stored at exactly `pathname`, or null. */
export async function findBlobByPathname(pathname: string): Promise<string | null> {
  const { blobs } = await list({ prefix: pathname, limit: 10 });
  return blobs.find((blob) => blob.pathname === pathname)?.url ?? null;
}

export async function deleteFromBlob(url: string): Promise<void> {
  await del(url);
} 