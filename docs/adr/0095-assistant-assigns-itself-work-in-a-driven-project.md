# An Assistant may assign work to itself inside a driven project

## Status

Accepted — 2026-12-18 (feature "Project driver", PRD page `cmxs3pbwt0009l907n0j6ceqe`, ticket
`damp.peak`). Extends [ADR-0067](0067-assistant-is-an-owned-external-agent.md), where only a person's
assignment starts an Agent run.

## Decision

When a project's DRI turns on the **Project driver**, their Assistant may start work in that project
without a person assigning it each time:

- Each weekday morning the app itself starts a **Project check**: an Agent run on the desk's standing
  Action "Drive my projects", one desk per (DRI, workspace). Nobody assigns it for each check.
- The check may start at most one piece of work for each project, with the run tool
  `start-driver-work`. The Assistant creates an Action in the project, or joins one that is unassigned
  or assigned only to the DRI, and assigns itself. The DRI stays assigned. The work run's requester is
  the DRI, so the result reaches their Delegated tab, as for work they assigned.

The server, not the prompt, holds the limits, under the project's row lock and in the transaction that
writes the work: only a project the desk drives; at most one piece of work for each project on one
local day; none while two finished results in the project are not reviewed; never an Action assigned
to anyone other than the DRI. The run still proposes and never completes, cancels or deletes anything
(`assistantLimits.ts` is unchanged). Without a standing permission (V2) the driver sends no message to
anyone but the DRI.

## Considered options

- **Only a person's assignment starts a run (ADR-0067 as it was).** The DRI would have to assign each
  piece of work by hand, which is the attention the driver exists to save.
- **Take over the DRI's Actions.** Things the DRI means to do would leave their list. The Assistant
  joins as a helper instead.
- **One large run that also does the work.** A failure halfway loses the rest, and the DRI reviews one
  mixed result. The check plans; each piece of work is its own run.

## Consequences

A run can now start another run without a person's act in between. The limits above, the daily claim
of the check and the allowance gate keep that bounded: at most one check a day for each desk (plus one
retry and one for each answer), and at most one new piece of work for each project a day.
