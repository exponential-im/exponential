-- CreateEnum
CREATE TYPE "TicketLabelRuleKind" AS ENUM ('REPO', 'EPIC', 'TYPE', 'PRODUCT');

-- CreateTable
CREATE TABLE "TicketLabelRule" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "kind" "TicketLabelRuleKind" NOT NULL,
    "match" TEXT NOT NULL,
    "tagId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketLabelRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TicketLabelRule_workspaceId_kind_idx" ON "TicketLabelRule"("workspaceId", "kind");

-- CreateIndex
CREATE INDEX "TicketLabelRule_tagId_idx" ON "TicketLabelRule"("tagId");

-- CreateIndex
CREATE UNIQUE INDEX "TicketLabelRule_workspaceId_kind_match_tagId_key" ON "TicketLabelRule"("workspaceId", "kind", "match", "tagId");

-- AddForeignKey
ALTER TABLE "TicketLabelRule" ADD CONSTRAINT "TicketLabelRule_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketLabelRule" ADD CONSTRAINT "TicketLabelRule_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "Tag"("id") ON DELETE CASCADE ON UPDATE CASCADE;
