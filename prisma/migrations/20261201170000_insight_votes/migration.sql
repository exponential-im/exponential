-- Vote count a feedback board reports for an insight it filed through a form
-- with `exposeStatus` (see "Insight votes" in CONTEXT.md).
ALTER TABLE "Insight" ADD COLUMN "votes" INTEGER NOT NULL DEFAULT 0;
