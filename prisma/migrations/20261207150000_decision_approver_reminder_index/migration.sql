-- The approval reminder cron reads pending, un-reminded approver rows whose
-- response window has passed, oldest first, every two minutes.
--
-- A plain build, not CONCURRENTLY: the table is created by
-- 20261201090000_decision_approvers and ships in the same release, so it is
-- empty or near-empty when this runs and the write lock is momentary.
-- CreateIndex
CREATE INDEX "DecisionApprover_state_remindedAt_requestedAt_idx" ON "DecisionApprover"("state", "remindedAt", "requestedAt");
