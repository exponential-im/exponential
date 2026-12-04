-- Required approvers on a Decision (ADR-0090). Additive: one enum, one table.
-- A row names a workspace member or a Position; while any row is not APPROVED
-- the Decision cannot be accepted. user / position / respondedBy are SET NULL on
-- delete so a requirement is never dropped silently.

-- CreateEnum
CREATE TYPE "DecisionApprovalState" AS ENUM ('PENDING', 'APPROVED', 'DECLINED');

-- CreateTable
CREATE TABLE "DecisionApprover" (
    "id" TEXT NOT NULL,
    "decisionId" TEXT NOT NULL,
    "userId" TEXT,
    "positionId" TEXT,
    "label" TEXT NOT NULL,
    "state" "DecisionApprovalState" NOT NULL DEFAULT 'PENDING',
    "respondedById" TEXT,
    "respondedAt" TIMESTAMP(3),
    "comment" TEXT,
    "requestedAt" TIMESTAMP(3),
    "remindedAt" TIMESTAMP(3),
    "addedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DecisionApprover_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DecisionApprover_userId_state_idx" ON "DecisionApprover"("userId", "state");

-- CreateIndex
CREATE INDEX "DecisionApprover_positionId_idx" ON "DecisionApprover"("positionId");

-- CreateIndex
CREATE UNIQUE INDEX "DecisionApprover_decisionId_userId_key" ON "DecisionApprover"("decisionId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "DecisionApprover_decisionId_positionId_key" ON "DecisionApprover"("decisionId", "positionId");

-- AddForeignKey
ALTER TABLE "DecisionApprover" ADD CONSTRAINT "DecisionApprover_decisionId_fkey" FOREIGN KEY ("decisionId") REFERENCES "Decision"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionApprover" ADD CONSTRAINT "DecisionApprover_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionApprover" ADD CONSTRAINT "DecisionApprover_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "Position"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionApprover" ADD CONSTRAINT "DecisionApprover_respondedById_fkey" FOREIGN KEY ("respondedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionApprover" ADD CONSTRAINT "DecisionApprover_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

