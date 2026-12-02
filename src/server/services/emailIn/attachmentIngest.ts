/**
 * Embed Email-in attachments (D-0112). The webhook stores each attachment and
 * leaves its `Document` at `ingestionStatus: "pending"`; this sweep, run by the
 * `ingest-email-attachments` cron, downloads it, extracts its text and embeds
 * it, so a large PDF never holds up the webhook (and Postmark never retries
 * it for a timeout).
 *
 * Only Documents the webhook made are touched: `sourceType: email_attachment`,
 * tied to a Page, and stored on Vercel Blob. `document.create` lets anyone set
 * `email_attachment` with any `sourceUri`, and fetching that would be a
 * server-side request to an address they chose.
 */
import type { PrismaClient } from "@prisma/client";

import { extractText } from "~/lib/document-parser";
import { getKnowledgeService } from "~/server/services/KnowledgeService";
import { DocumentSource } from "~/server/services/embedding/sources/DocumentSource";

/** Documents per run; each is a download, an extraction and a few embedding calls. */
const BATCH = 5;
/** A row left `processing` this long was abandoned by a run that died. */
const STALE_PROCESSING_MS = 30 * 60 * 1000;

export interface AttachmentIngestResult {
  checked: number;
  completed: number;
  failed: number;
  /** Deleted by a user while this run was embedding them. */
  deleted: number;
}

/** Whether `uri` is a file this app stored on Vercel Blob. */
export function isOwnBlobUrl(uri: string | null): boolean {
  if (!uri) return false;
  try {
    const url = new URL(uri);
    return url.protocol === "https:" && url.hostname.endsWith(".public.blob.vercel-storage.com");
  } catch {
    return false;
  }
}

export async function ingestPendingEmailAttachments(
  db: PrismaClient,
  options: { fetchFile?: (url: string) => Promise<Buffer> } = {},
): Promise<AttachmentIngestResult> {
  const fetchFile =
    options.fetchFile ??
    (async (url: string) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Download failed: ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    });

  await db.document.updateMany({
    where: {
      sourceType: "email_attachment",
      ingestionStatus: "processing",
      updatedAt: { lt: new Date(Date.now() - STALE_PROCESSING_MS) },
    },
    data: { ingestionStatus: "pending" },
  });

  const pending = await db.document.findMany({
    where: {
      sourceType: "email_attachment",
      ingestionStatus: "pending",
      knowledgePageId: { not: null },
    },
    orderBy: { createdAt: "asc" },
    take: BATCH,
  });

  const result: AttachmentIngestResult = {
    checked: pending.length,
    completed: 0,
    failed: 0,
    deleted: 0,
  };
  for (const document of pending) {
    // Claim it, so two overlapping runs never embed the same file.
    const claimed = await db.document.updateMany({
      where: { id: document.id, ingestionStatus: "pending" },
      data: { ingestionStatus: "processing" },
    });
    if (claimed.count !== 1) continue;

    try {
      if (!isOwnBlobUrl(document.sourceUri)) {
        throw new Error("Not a file stored by Email-in");
      }
      const bytes = await fetchFile(document.sourceUri!);
      const { text } = await extractText(bytes, document.mimeType ?? "", document.title);
      const outcome = await getKnowledgeService(db).embedSource(
        DocumentSource.fromEntity(document, text),
      );
      if (!outcome.success) throw new Error(outcome.error ?? "Embedding failed");
      // updateMany, not update: a user may delete the Document while a large
      // file is embedding, and a missing row must not abort the batch.
      const done = await db.document.updateMany({
        where: { id: document.id },
        data: { ingestionStatus: "completed", chunkCount: outcome.chunkCount, ingestionError: null },
      });
      if (done.count === 0) {
        // Deleted mid-run: drop the chunks this run just wrote for it.
        await db.knowledgeChunk.deleteMany({ where: { sourceType: "document", sourceId: document.id } });
        result.deleted += 1;
        continue;
      }
      result.completed += 1;
    } catch (error) {
      const marked = await db.document.updateMany({
        where: { id: document.id },
        data: {
          ingestionStatus: "failed",
          ingestionError: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
        },
      });
      if (marked.count === 0) {
        // Deleted mid-run. embedSource writes all-or-nothing, but the success
        // write may have failed after it committed, so clear any chunks.
        await db.knowledgeChunk.deleteMany({ where: { sourceType: "document", sourceId: document.id } });
        result.deleted += 1;
      } else {
        result.failed += 1;
      }
    }
  }
  return result;
}
