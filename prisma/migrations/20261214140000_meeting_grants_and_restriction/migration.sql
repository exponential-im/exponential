-- Meeting grants and restricted meetings (ADR-0092). Additive: the flag
-- defaults to false and the grant table starts empty, so every existing
-- Meeting keeps its current visibility.

-- AlterTable
ALTER TABLE "TranscriptionSession" ADD COLUMN     "isInviteOnly" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "TranscriptionSessionMember" (
    "id" TEXT NOT NULL,
    "transcriptionSessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'viewer',
    "invitedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TranscriptionSessionMember_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TranscriptionSessionMember_userId_idx" ON "TranscriptionSessionMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "TranscriptionSessionMember_transcriptionSessionId_userId_key" ON "TranscriptionSessionMember"("transcriptionSessionId", "userId");

-- AddForeignKey
ALTER TABLE "TranscriptionSessionMember" ADD CONSTRAINT "TranscriptionSessionMember_transcriptionSessionId_fkey" FOREIGN KEY ("transcriptionSessionId") REFERENCES "TranscriptionSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TranscriptionSessionMember" ADD CONSTRAINT "TranscriptionSessionMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TranscriptionSessionMember" ADD CONSTRAINT "TranscriptionSessionMember_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
