# Required approvers gate acceptance; approving is a person's act

## Status

Accepted on 2026-12-01. Extends [ADR-0060](0060-decisions-beside-adrs-one-log.md) and
[ADR-0070](0070-agents-propose-decisions-people-confirm.md); applies record integrity
([ADR-0071](0071-agent-principles-fixed-invariants.md)) to approvals. Built on four defaults
(OD-1 to OD-4 in the Decision sign-off PRD). James decided OD-1 on 2026-12-07; OD-2 to OD-4 are
still provisional and are marked below.

## Context

A Decision recorded who decided, not who had to agree. In the CLEAR workspace an ingestion router
was built from a design doc whose three decisions had three different accountable people. One was
accepted in a meeting of four, one was never recorded, and one was logged after the build and is
still Proposed. The app could not show "waiting on the Project Lead", remind her, or stop the
Decision being accepted without her.

## Decision

- A Decision can name **required approvers** in a new table, `DecisionApprover`: each row is a
  workspace member or a **Position**, with a state (`PENDING`, `APPROVED`, `DECLINED`).
- **Acceptance is gated.** Every path that sets `ACCEPTED` (the status menu, confirm-as-accepted,
  a resolution draft) is refused, naming who it is waiting on, while any row is not `APPROVED`.
  The last approval moves a Proposed Decision to Accepted. A Decision with no approver rows takes
  the code paths it took before.
- **Approving is deciding, so only a person does it**, signed in as themselves
  (`humanOnlyProcedure`). No agent principal (an agent key, Zoe, a chat gateway) can approve or
  decline. An agent may name an approver at any time, which only tightens a Decision, and may
  remove one only before the Decision is confirmed.
- Approvals are **open** only while the Decision is confirmed and Proposed. Approvers can be named
  earlier; they are asked when it gets there.
- An approver who approves becomes a **decider**. Declining needs a comment and leaves the
  Decision Proposed.
- A **Position** row is resolved to its holders when someone answers, not when it is named, so a
  new holder inherits a pending approval. Only holders who are people count. A row nobody can
  answer (the member left, the Position has no person as holder) is **blocked**: it still counts
  as not approved.
- A change to the **statement** clears every approval, and so does re-opening a decided Decision.
  A body edit does not *(OD-2, provisional)*.
- There is **no override**. Only a workspace admin (or the workspace owner) may remove a required
  approver; edit access is not enough, and neither is owning the Decision. The removal is written
  to the activity feed and the approver is told *(OD-1, decided by James on 2026-12-07; the rule
  is one function, `canRemoveApprover`)*. Removing the last un-approved approver does not accept the
  Decision.
- Approvers are asked all at once *(OD-4, provisional)* and reminded once after two working days
  *(OD-3, provisional: a constant, not a workspace setting)*.

All approval rules live in one module, `services/decisions/decisionApprovals`.

## Considered options

- **A "required" flag on `DecisionDecider`.** Rejected: a decider is recorded after the fact and
  may be an external meeting participant with no account; an approver must be able to sign in.
  The table is keyed on email, which a Position does not have.
- **Approval state as JSON on `Decision`.** Rejected: "waiting on me" has to be one indexed WHERE
  shared by the Decision Log, the Inbox and the reminder cron.
- **A new status, `AWAITING_APPROVAL`.** Rejected: the status vocabulary is shared with ADRs so the
  Log has one status column (ADR-0060). "Waiting on" is derived from the rows while the status
  stays `PROPOSED`.
- **Resolve a Position to its holders when it is named.** Rejected: holders change.
- **A soft gate (warn, then allow).** Rejected: the case above happened because nothing stopped the
  build, and a warning would have been clicked through.
- **Accept automatically when the last un-approved approver is removed.** Rejected: removing
  someone is not agreement.

## Consequences

- One additive migration: the `DecisionApprovalState` enum and the `DecisionApprover` table.
- A Decision with approvers cannot be created as Accepted. It starts Proposed.
- An Open question with approvers has to be marked Proposed before anyone can approve it.
- The CLI, SDK and MCP server can name approvers once they pass the new inputs through, and none
  of them can approve.
