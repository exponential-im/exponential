import type { PrismaClient } from "@prisma/client";

import { deleteFromBlob } from "~/lib/blob";
import { isOwnBlobUrl } from "~/server/services/emailIn/attachmentIngest";

/**
 * Delete an Email-in attachment's stored file. Blob URLs are public, so a
 * withdrawn attachment must not stay downloadable. A failure is logged, not
 * thrown, so the row can still be removed.
 */
export async function deleteAttachmentFile(document: {
  id: string;
  sourceType: string;
  sourceUri: string | null;
}): Promise<void> {
  if (document.sourceType !== "email_attachment" || !isOwnBlobUrl(document.sourceUri)) return;
  try {
    await deleteFromBlob(document.sourceUri!);
  } catch (error) {
    console.error(`[emailIn] Failed to delete the file of document ${document.id}:`, error);
  }
}

/**
 * Remove the Documents filed under a Page before the Page is deleted: their
 * files, their KnowledgeChunks, then the rows. The foreign key's cascade would
 * otherwise delete only the rows, leaving the public files and orphaned chunks.
 */
export async function deletePageDocuments(db: PrismaClient, pageId: string): Promise<void> {
  const documents = await db.document.findMany({
    where: { knowledgePageId: pageId },
    select: { id: true, sourceType: true, sourceUri: true },
  });
  if (documents.length === 0) return;
  await Promise.all(documents.map((d) => deleteAttachmentFile(d)));
  const ids = documents.map((d) => d.id);
  await db.$transaction([
    db.knowledgeChunk.deleteMany({ where: { sourceType: "document", sourceId: { in: ids } } }),
    db.document.deleteMany({ where: { id: { in: ids } } }),
  ]);
}
