-- The approval reminder cron reads pending, un-reminded approver rows whose
-- response window has passed, oldest first, every two minutes.
-- CreateIndex
CREATE INDEX "DecisionApprover_state_remindedAt_requestedAt_idx" ON "DecisionApprover"("state", "remindedAt", "requestedAt");
