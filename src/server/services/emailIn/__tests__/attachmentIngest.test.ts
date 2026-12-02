import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/lib/document-parser", () => ({
  extractText: vi.fn(async () => ({ text: "extracted" })),
}));
const embedSource = vi.fn();
vi.mock("~/server/services/KnowledgeService", () => ({
  getKnowledgeService: () => ({ embedSource }),
}));
vi.mock("~/server/services/embedding/sources/DocumentSource", () => ({
  DocumentSource: { fromEntity: () => ({}) },
}));

const { ingestPendingEmailAttachments } = await import("../attachmentIngest");

const db = mockDeep<PrismaClient>();
const fetchFile = async () => Buffer.from("%PDF");

function pendingDoc(id: string) {
  return {
    id,
    title: `${id}.pdf`,
    mimeType: "application/pdf",
    sourceUri: `https://x.public.blob.vercel-storage.com/${id}.pdf`,
  };
}

describe("ingestPendingEmailAttachments", () => {
  beforeEach(() => {
    mockReset(db);
    embedSource.mockReset();
    db.document.findMany.mockResolvedValue([pendingDoc("a"), pendingDoc("b")] as never);
  });

  it("keeps going when a Document is deleted mid-run, and drops its new chunks", async () => {
    embedSource.mockResolvedValue({ success: true, chunkCount: 2 });
    db.document.updateMany.mockImplementation((async (args: { where: { id?: string }; data: { ingestionStatus?: string } }) => {
      // "a" disappears after it is claimed.
      if (args.where.id === "a" && args.data.ingestionStatus === "completed") return { count: 0 };
      return { count: 1 };
    }) as never);

    const result = await ingestPendingEmailAttachments(db, { fetchFile });

    expect(result).toMatchObject({ checked: 2, completed: 1, deleted: 1, failed: 0 });
    expect(db.knowledgeChunk.deleteMany).toHaveBeenCalledWith({
      where: { sourceType: "document", sourceId: "a" },
    });
  });

  it("does not throw when a failed Document was deleted mid-run", async () => {
    embedSource.mockResolvedValue({ success: false, error: "boom" });
    db.document.updateMany.mockImplementation((async (args: { where: { id?: string }; data: { ingestionStatus?: string } }) => {
      if (args.where.id === "a" && args.data.ingestionStatus === "failed") return { count: 0 };
      return { count: 1 };
    }) as never);

    const result = await ingestPendingEmailAttachments(db, { fetchFile });

    expect(result).toMatchObject({ checked: 2, completed: 0, deleted: 1, failed: 1 });
    expect(db.knowledgeChunk.deleteMany).toHaveBeenCalledWith({
      where: { sourceType: "document", sourceId: "a" },
    });
  });
});
