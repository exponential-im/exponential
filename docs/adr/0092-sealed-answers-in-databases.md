# Sealed answers in databases

## Status

Accepted on 2026-12-11 for a first version. Extends [ADR-0078](0078-databases-are-pages-with-properties.md) (Databases). Clickable mockup: [Sealed answers in databases](https://claude.ai/artifact/HKbSUN6xzBYu3SeodMtSgj).

## Context

Sometimes people must answer before they see each other's answers: planning poker, retro votes, hiring scorecards, or two people scoring how a message was meant and how it landed. In a Database today (ADR-0078 §4), anyone who can view the page sees a value the moment it is written. The value also goes into the page's Markdown, the search index, revisions and CSV.

## Decision

### 1. A Round seals properties

A **Round** belongs to a Database. It names:

- the **sealed properties** (number or select in v1);
- the **people** in the round (workspace members);
- for each sealed property, **who answers it**: `each` (every person answers every row) or `person` (the person a named person column holds, e.g. the row's `From` answers `Meant`);
- the **reveal scope**: `ROW` (a row shows once everyone due on it has answered) or `ROUND` (everything shows once everyone has pressed Submit);
- an optional **deadline**: at the deadline the round reveals what is in;
- **after the reveal**: `LOCK` (redo a row with Vote again, ROW scope only) or `CHANGE` (a person may change their answer; the first revealed one stays, shown as "was …");
- **anonymous** or not. An anonymous round shows values without names, also after the reveal.

### 2. Answers live in their own table

```
DatabaseRound        databaseId, name, propertyIds, answeredBy, revealScope, closesAt?,
                     afterReveal, anonymous, createdById, revealedAt?, revealReason?, closedAt?
DatabaseRoundMember  roundId, userId, submittedAt?
DatabaseRoundRow     roundId, rowPageId, attempt, revealedAt?, revealReason?
DatabaseAnswer       roundId, rowPageId, propertyId, userId, attempt, value,
                     firstRevealedValue?, changedAfterRevealAt?
DatabaseRoundEvent   roundId, rowPageId?, actorId?, kind, detail?   (the round log; never a value)
```

Before the reveal nothing is written to the row's `properties`. So `listRows`, sort, filter, the Markdown projection, embeddings, revisions and CSV leak nothing, without any of them having to know about rounds.

At the reveal:

- a `person` property is copied into `properties` as an ordinary value, with a revision. From then on it behaves like any cell.
- an `each` property stays in `DatabaseAnswer`. The projection renders it as `James 3 · Andi 5 (avg 4)`, or values only when anonymous. Before the reveal it renders `Sealed · 2 of 3 answered`.

### 3. Permissions

**Nobody sees an answer before everybody sees it.**

- Answering needs **view** access and membership of the round, not edit access. For a `person` property, only the person the row names may answer.
- Starting a round needs **edit** access.
- Reveal early, close, change the people, and Vote again: the round's starter or the page's owner. Each is in the log.
- Workspace owners and admins get no escape hatch (as in ADR-0069).
- While a round is open, a sealed property can't be written by `updateRow`, `createRow` or CSV import, and can't be removed or retyped.
- An agent answers as the user it is signed in as, under the same rules.
- Sealing is a product rule, not encryption. People who can read the Postgres database can read answers.

### 4. API and UI

New `database.*` procedures: `createRound`, `getRounds`, `answer`, `submit`, `reveal`, `revote`, `closeRound`, `updateRoundMembers`. `getRounds` returns, for the caller, each sealed cell's state: their own answer, who has answered, and revealed values. `listRows` does not change.

The table header gets **Seal answers…** (a dialog with templates: Planning poker, Retro votes, Hiring scorecard, Meant vs landed). An open round shows a banner with progress, Submit and Reveal now. Sealed cells show your own answer, or a lock with "answered" or "waiting".

A deadline is applied lazily: the first read or write after `closesAt` reveals the round.

## Not in v1

- Formula aggregates over `each` answers (avg, spread). They wait for formulas (PR #1270); v1 shows the average and spread in the cell.
- Notifications and reminders; a scheduled job for deadlines.
- SDK, CLI and MCP operations. They follow in their own repos, SDK first.
- Retro vote budgets ("3 votes each").
- Writing poker results into `Ticket.points`. A database never writes a Ticket (ADR-0078 §1); a person or the estimate-points skill does it through the tickets API.

## Considered options

- **Hide cells with view filters or column permissions.** Rejected. The value would still be in `properties`, so every reader would leak it.
- **Store answers in `properties` and mask them on read.** Rejected for the same reason: every reader, now and later, would need to remember the mask.
- **One column per person.** Rejected: a schema change per person; `person` answering covers the two-column case.
- **A separate Forms or Polls feature.** Rejected. Answers belong in a table next to other columns and views.

## Consequences

- Five new tables; no change to existing rows.
- `CONTEXT.md` gains **Round**, **Sealed property** and **Reveal**.
