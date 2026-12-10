# A ceremony may queue an Assistant prep run, and its agenda waits for it

## Status

Proposed on 2026-12-10. Awaits James. Extends [ADR-0059](0059-ceremony-definition-with-occurrences.md)
(agendas are deterministic sections; the LLM only narrates) and builds on
[ADR-0067](0067-assistant-is-an-owned-external-agent.md) (Agent runs, the `LOCAL_CLI` runner).
Asked for by Syntrofi's ADR 0008 (meeting prep: Exponential schedules and counts, the local
runner reads and judges). The plan and tickets are in
[docs/plans/2026-12-meeting-prep.md](../plans/2026-12-meeting-prep.md).

## Context

An agenda is generated and posted to Matrix in one step, `leadTimeHours` before the meeting
(`sweepDueAgendas`, hourly). The sections count what Exponential holds. What the week actually
changed lives elsewhere: Matrix DMs, Granola, mail. Those are readable only on the owner's machine,
and `exponential runner` already works Agent runs there (`executor = LOCAL_CLI`).

Syntrofi wants a run to read those sources and write one dated, sourced **Project update** per
project in scope, before the agenda goes out. Two things stop that today:

- Nothing queues the run at the right time. A Claude Desktop scheduled task can, but it dies
  silently at a permission prompt and reports success.
- Anything written after generation misses the Matrix post. The agenda is posted once, at
  generation, and hand items can only be added afterwards.

## Decision

1. **A ceremony may name a prep Assistant.** New optional fields on `Ceremony`: `prepAssistantId`
   (an Assistant its owner may assign), `prepInstructions` (Markdown: what the run does, for
   example "follow the `prep-leadership-weekly` skill"), and `prepLeadHours` (how long before
   agenda generation the run is queued; default 6).
2. **The occurrence sweep queues it.** When an occurrence comes within `leadTimeHours +
   prepLeadHours` of its start, the sweep creates one Action ("Prep: Leadership Weekly, 17 Dec"),
   assigned to the prep Assistant, with the instructions and the occurrence link in its
   description, and stores it on `CeremonyOccurrence.prepActionId` (unique). Assigning starts the
   Agent run through the existing path (`enqueueAgentRunsForAssignees`); a `LOCAL_CLI` Assistant's
   runner claims it. Idempotent: an occurrence with a prep Action never gets a second.
3. **Generation waits, with a bound.** At the agenda's due time, the sweep looks at the prep run:
   - finished (any terminal status): generate now;
   - `RUNNING` (a runner has it): wait, up to `PREP_GRACE_HOURS` (2) past the due time;
   - `QUEUED` (no runner has claimed it): do not wait. The runner is off, and waiting would only
     delay the deterministic half.
   When generation goes ahead without a finished run, the agenda says so in a fixed line at the
   top: "Prep did not finish: the runner did not pick it up" (or "… was still running" / "…
   failed"). It is a section item, not narration, so it shows in the app and in the Matrix post.
4. **A finished run pulls the agenda forward.** The Agent-run finish hook (`onRunFinished`), for a
   run whose Action is some occurrence's `prepActionId`, generates and circulates that occurrence's
   agenda at once if it is due and not yet circulated. The hourly sweep is the safety net.
5. **The run writes data, never the agenda.** Its output is Project updates
   (`projectUpdate.add`, with sources, see the plan) and, if it wants, Decisions or comments
   through the ordinary procedures. The agenda reads them like any other row. Sections stay
   queries; the LLM still only narrates (ADR-0059).

## Considered alternatives

- **Post the agenda, then post the prep as a reply.** Rejected: the room reads the first post, and
  the prep's facts never reach the project cards.
- **Regenerate and repost after the run.** Rejected: two posts per meeting, and the second one
  edits what people may have already read.
- **Run the prep on the server.** Rejected: the server cannot read Matrix DMs, Granola or the
  owner's mail (Syntrofi ADR 0007).
- **Wait for a QUEUED run too.** Rejected: a machine that is off would hold the agenda for the
  whole grace window every week, and the deterministic half is worth sending on time.

## Consequences

- The agenda is late by at most `PREP_GRACE_HOURS` when a runner is working, and never late when
  no runner is. Either way it says what happened.
- One Action per occurrence lands in the prep Assistant's owner's list. It is the run's audit
  trail (transcript, summary, time entry) and is completed by the owner as usual.
- `sweepDueAgendas` gains a dependency on Agent runs. The wait rule is one pure function
  (`prepGate(run, dueAt, now)`), tested on its own.
- The prep Assistant must belong to the ceremony's workspace (its shadow user is a member), or the
  run cannot read or write there. The editor only offers those.
