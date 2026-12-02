import { type PutBlobResult } from '@vercel/blob';
import { del, put } from '@vercel/blob';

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

export async function deleteFromBlob(url: string): Promise<void> {
  await del(url);
} 