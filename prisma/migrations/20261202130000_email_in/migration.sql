-- Email-in V1 (ticket plum.owl, D-0110..D-0112).

-- Attachments filed with a Page: access follows the Page.
ALTER TABLE "Document" ADD COLUMN "knowledgePageId" TEXT;
CREATE INDEX "Document_knowledgePageId_idx" ON "Document"("knowledgePageId");
ALTER TABLE "Document" ADD CONSTRAINT "Document_knowledgePageId_fkey" FOREIGN KEY ("knowledgePageId") REFERENCES "KnowledgePage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One accepted inbound email: audit row and idempotency key.
CREATE TABLE "InboundEmail" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "channelLinkId" TEXT,
    "workspaceId" TEXT NOT NULL,
    "senderUserId" TEXT,
    "fromEmail" TEXT NOT NULL,
    "subject" TEXT,
    "status" TEXT NOT NULL DEFAULT 'processing',
    "knowledgePageId" TEXT,
    "attachmentCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InboundEmail_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InboundEmail_messageId_key" ON "InboundEmail"("messageId");
CREATE INDEX "InboundEmail_workspaceId_idx" ON "InboundEmail"("workspaceId");
CREATE INDEX "InboundEmail_channelLinkId_idx" ON "InboundEmail"("channelLinkId");
CREATE INDEX "InboundEmail_senderUserId_idx" ON "InboundEmail"("senderUserId");
CREATE INDEX "InboundEmail_knowledgePageId_idx" ON "InboundEmail"("knowledgePageId");

ALTER TABLE "InboundEmail" ADD CONSTRAINT "InboundEmail_channelLinkId_fkey" FOREIGN KEY ("channelLinkId") REFERENCES "ChannelLink"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InboundEmail" ADD CONSTRAINT "InboundEmail_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InboundEmail" ADD CONSTRAINT "InboundEmail_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InboundEmail" ADD CONSTRAINT "InboundEmail_knowledgePageId_fkey" FOREIGN KEY ("knowledgePageId") REFERENCES "KnowledgePage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
