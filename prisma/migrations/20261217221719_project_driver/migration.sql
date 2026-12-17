-- CreateEnum
CREATE TYPE "DriverWaitingOn" AS ENUM ('DRI', 'MEMBER', 'OUTSIDE', 'ASSISTANT');

-- CreateEnum
CREATE TYPE "DriverQuestionStatus" AS ENUM ('OPEN', 'ANSWERED', 'PARK_PROPOSED', 'PARKED', 'CANCELLED');

-- CreateTable
CREATE TABLE "ProjectDriver" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "enabledById" TEXT NOT NULL,
    "enabledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "pausedReason" TEXT,
    "nextMove" TEXT,
    "waitingOn" "DriverWaitingOn",
    "waitingOnUserId" TEXT,
    "waitingOnText" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectDriver_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProjectDriverDesk" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "lastCheckDate" TEXT,
    "failedDays" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProjectDriverDesk_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DriverQuestion" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "projectId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "recommendation" TEXT NOT NULL,
    "status" "DriverQuestionStatus" NOT NULL DEFAULT 'OPEN',
    "answer" TEXT,
    "timesShown" INTEGER NOT NULL DEFAULT 0,
    "sourceRunId" TEXT,
    "askedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "DriverQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProjectDriverWork" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "runId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProjectDriverWork_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProjectDriver_projectId_key" ON "ProjectDriver"("projectId");

-- CreateIndex
CREATE INDEX "ProjectDriver_enabledById_enabled_idx" ON "ProjectDriver"("enabledById", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectDriverDesk_actionId_key" ON "ProjectDriverDesk"("actionId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectDriverDesk_userId_workspaceId_key" ON "ProjectDriverDesk"("userId", "workspaceId");

-- CreateIndex
CREATE INDEX "DriverQuestion_userId_status_idx" ON "DriverQuestion"("userId", "status");

-- CreateIndex
CREATE INDEX "DriverQuestion_projectId_idx" ON "DriverQuestion"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "DriverQuestion_userId_number_key" ON "DriverQuestion"("userId", "number");

-- CreateIndex
CREATE INDEX "ProjectDriverWork_projectId_startedAt_idx" ON "ProjectDriverWork"("projectId", "startedAt");

-- CreateIndex
CREATE INDEX "ProjectDriverWork_actionId_idx" ON "ProjectDriverWork"("actionId");

-- AddForeignKey
ALTER TABLE "ProjectDriver" ADD CONSTRAINT "ProjectDriver_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectDriver" ADD CONSTRAINT "ProjectDriver_enabledById_fkey" FOREIGN KEY ("enabledById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectDriverDesk" ADD CONSTRAINT "ProjectDriverDesk_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectDriverDesk" ADD CONSTRAINT "ProjectDriverDesk_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectDriverDesk" ADD CONSTRAINT "ProjectDriverDesk_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "Action"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DriverQuestion" ADD CONSTRAINT "DriverQuestion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DriverQuestion" ADD CONSTRAINT "DriverQuestion_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectDriverWork" ADD CONSTRAINT "ProjectDriverWork_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectDriverWork" ADD CONSTRAINT "ProjectDriverWork_actionId_fkey" FOREIGN KEY ("actionId") REFERENCES "Action"("id") ON DELETE CASCADE ON UPDATE CASCADE;
