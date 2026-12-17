-- Matrix room relay (ADR-0094): every outbox read (each 5 seconds) looks for
-- runs that finished in the last 24 hours without a final outbox row.

-- CreateIndex
CREATE INDEX "AgentRun_finishedAt_idx" ON "AgentRun"("finishedAt");
