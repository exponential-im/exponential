-- Matrix room relay (ADR-0094): the Room outbox, and one Room Action per
-- (thread, Assistant).

-- CreateTable
CREATE TABLE "MatrixRoomOutbox" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "roomId" TEXT NOT NULL,
    "threadRootEventId" TEXT NOT NULL,
    "mentionEventId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "body" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "postedAt" TIMESTAMP(3),

    CONSTRAINT "MatrixRoomOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MatrixRoomOutbox_runId_kind_key" ON "MatrixRoomOutbox"("runId", "kind");

-- CreateIndex
CREATE INDEX "MatrixRoomOutbox_postedAt_createdAt_idx" ON "MatrixRoomOutbox"("postedAt", "createdAt");

-- CreateIndex
CREATE INDEX "MatrixRoomOutbox_actionId_idx" ON "MatrixRoomOutbox"("actionId");

-- AddForeignKey
ALTER TABLE "MatrixRoomOutbox" ADD CONSTRAINT "MatrixRoomOutbox_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One Room Action per (thread, Assistant): two mentions that arrive together
-- cannot make two. Partial, so no other source is constrained. Not in
-- schema.prisma (Prisma cannot express a partial index); the relay treats the
-- P2002 it raises as "already made".
CREATE UNIQUE INDEX "Action_matrix_thread_source_key" ON "Action"("sourceId") WHERE "sourceType" = 'matrix_thread';
