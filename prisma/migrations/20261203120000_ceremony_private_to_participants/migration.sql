-- A ceremony's notes and pre-read pages can be private to its participants
-- (ADR-0069 amendment, 2026-12-03). Off for every existing ceremony.
ALTER TABLE "Ceremony" ADD COLUMN "privateToParticipants" BOOLEAN NOT NULL DEFAULT false;
