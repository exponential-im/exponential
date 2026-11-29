-- Auto-confirm high-confidence Proposed time (ADR-0088)
ALTER TABLE "User" ADD COLUMN "timeAutoConfirm" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "TimeEntry" ADD COLUMN "placementConfidence" TEXT;
ALTER TABLE "TimeEntry" ADD COLUMN "autoConfirmedAt" TIMESTAMP(3);
