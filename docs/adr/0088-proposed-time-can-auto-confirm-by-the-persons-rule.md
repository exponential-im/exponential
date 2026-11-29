# Proposed time can auto-confirm, by a rule the person turned on

## Status

Accepted on 2026-11-29. Amends [ADR-0061](0061-time-entries-belong-to-the-owner.md), which made
confirming Proposed time a person's act. Decided by James while finishing the Daily worklog.

## Context

ADR-0061 says every agent-written time entry stays Proposed until its owner confirms it. In
practice nobody did: in the two weeks before this decision, not one of the Daily worklog's
several hundred entries was confirmed, so none of it reached spent time, roll-ups or reports.
Reviewing 30 to 60 entries a day by hand is the step people skip, and a day nobody confirms is
a day the time tracking never happened.

## Decision

A person can turn on **auto-confirm** (`User.timeAutoConfirm`, off by default, human-only to
change). An hourly cron then confirms their Proposed time when all of these hold:

- the Daily worklog wrote it (`source = "claude-desktop"`, an agent as author);
- the writer rated its Action placement **high** (`TimeEntry.placementConfidence`): an
  explicit reference, or a very confident AI pick;
- its Action still has a Ticket or Project;
- nobody has touched it for 48 hours (`updatedAt`), so the person had two days to correct it.

It goes through the same confirm path as "Confirm day" (spent time, activity) and stamps
`autoConfirmedAt`. Agents still cannot confirm anything: the cron acts on the person's own
standing rule, not on an agent's say-so, which keeps ADR-0061 and ADR-0070's point that an agent
never turns its guess into a fact.

## Considered options

- **Let the agent confirm directly.** Rejected: the guess and the confirmation come from the same
  writer, so nothing checks the guess.
- **Confirm everything after 48h.** Rejected: medium and AI-unsure placements are often wrong,
  and confirmed time is the person's record, which agents can no longer change.
- **Keep confirmation manual and nudge harder.** Rejected: the nudge already exists (a Proposed
  marker and a Confirm-day button) and two weeks of data said it doesn't happen.

## Consequences

- `TimeEntry` gains `placementConfidence` and `autoConfirmedAt`; `User` gains `timeAutoConfirm`.
- `time log` entries can carry `placementConfidence` (SDK and CLI pass it through).
- The confirm transaction now re-checks `PROPOSED` when it writes, so a person editing an entry
  while the cron confirms it cannot have its minutes counted twice.
