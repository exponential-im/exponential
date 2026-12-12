-- Sealed answers in databases (ADR-0092). Additive: five new tables, two enums.
--   * `DatabaseRound` seals some properties of a database;
--   * `DatabaseRoundMember` is a person in the round (with Submit);
--   * `DatabaseRoundRow` is a row's attempt and reveal in a ROW-scope round;
--   * `DatabaseAnswer` holds each person's answer, never copied to a row's
--     `properties` before the reveal;
--   * `DatabaseRoundEvent` is the round log (no values).

-- CreateEnum
CREATE TYPE "DatabaseRoundRevealScope" AS ENUM ('ROW', 'ROUND');

-- CreateEnum
CREATE TYPE "DatabaseRoundAfterReveal" AS ENUM ('LOCK', 'CHANGE');

-- CreateTable
CREATE TABLE "DatabaseRound" (
    "id" TEXT NOT NULL,
    "databaseId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "propertyIds" JSONB NOT NULL,
    "answeredBy" JSONB NOT NULL,
    "revealScope" "DatabaseRoundRevealScope" NOT NULL,
    "afterReveal" "DatabaseRoundAfterReveal" NOT NULL,
    "anonymous" BOOLEAN NOT NULL DEFAULT false,
    "closesAt" TIMESTAMP(3),
    "revealedAt" TIMESTAMP(3),
    "revealReason" TEXT,
    "closedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DatabaseRound_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatabaseRoundMember" (
    "id" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DatabaseRoundMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatabaseRoundRow" (
    "id" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "rowPageId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "revealedAt" TIMESTAMP(3),
    "revealReason" TEXT,

    CONSTRAINT "DatabaseRoundRow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatabaseAnswer" (
    "id" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "rowPageId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "value" JSONB NOT NULL,
    "firstRevealedValue" JSONB,
    "changedAfterRevealAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DatabaseAnswer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DatabaseRoundEvent" (
    "id" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "rowPageId" TEXT,
    "actorId" TEXT,
    "kind" TEXT NOT NULL,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DatabaseRoundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DatabaseRound_databaseId_idx" ON "DatabaseRound"("databaseId");

-- CreateIndex
CREATE UNIQUE INDEX "DatabaseRoundMember_roundId_userId_key" ON "DatabaseRoundMember"("roundId", "userId");

-- CreateIndex
CREATE INDEX "DatabaseRoundMember_userId_idx" ON "DatabaseRoundMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "DatabaseRoundRow_roundId_rowPageId_key" ON "DatabaseRoundRow"("roundId", "rowPageId");

-- CreateIndex
CREATE INDEX "DatabaseRoundRow_rowPageId_idx" ON "DatabaseRoundRow"("rowPageId");

-- CreateIndex
CREATE UNIQUE INDEX "DatabaseAnswer_roundId_rowPageId_propertyId_userId_attempt_key" ON "DatabaseAnswer"("roundId", "rowPageId", "propertyId", "userId", "attempt");

-- CreateIndex
CREATE INDEX "DatabaseAnswer_rowPageId_idx" ON "DatabaseAnswer"("rowPageId");

-- CreateIndex
CREATE INDEX "DatabaseAnswer_userId_idx" ON "DatabaseAnswer"("userId");

-- CreateIndex
CREATE INDEX "DatabaseRoundEvent_roundId_createdAt_idx" ON "DatabaseRoundEvent"("roundId", "createdAt");

-- AddForeignKey
ALTER TABLE "DatabaseRound" ADD CONSTRAINT "DatabaseRound_databaseId_fkey" FOREIGN KEY ("databaseId") REFERENCES "PageDatabase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseRound" ADD CONSTRAINT "DatabaseRound_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseRoundMember" ADD CONSTRAINT "DatabaseRoundMember_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "DatabaseRound"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseRoundMember" ADD CONSTRAINT "DatabaseRoundMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseRoundRow" ADD CONSTRAINT "DatabaseRoundRow_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "DatabaseRound"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseRoundRow" ADD CONSTRAINT "DatabaseRoundRow_rowPageId_fkey" FOREIGN KEY ("rowPageId") REFERENCES "KnowledgePage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseAnswer" ADD CONSTRAINT "DatabaseAnswer_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "DatabaseRound"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseAnswer" ADD CONSTRAINT "DatabaseAnswer_rowPageId_fkey" FOREIGN KEY ("rowPageId") REFERENCES "KnowledgePage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseAnswer" ADD CONSTRAINT "DatabaseAnswer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DatabaseRoundEvent" ADD CONSTRAINT "DatabaseRoundEvent_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "DatabaseRound"("id") ON DELETE CASCADE ON UPDATE CASCADE;
