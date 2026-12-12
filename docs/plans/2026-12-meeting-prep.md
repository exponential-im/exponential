# Meeting prep: project updates on agendas, and a prep run before the agenda

Plan for items 5 and 6 of the meeting-prep split that Syntrofi's ADR 0008 asks of Exponential.
Items 1 to 4 are already PRs:

| Item | PR |
| --- | --- |
| 1. Decisions pending includes Decisions with no project | [#1311](https://github.com/exponential-im/exponential/pull/1311) |
| 2. Projects in scope by rule as well as by link (migration) | [#1313](https://github.com/exponential-im/exponential/pull/1313) |
| 3. Stale and ended projects ask "close, extend or rewrite?" | [#1314](https://github.com/exponential-im/exponential/pull/1314) |
| 4. Deadlines section | [#1315](https://github.com/exponential-im/exponential/pull/1315) |

The target flow, once 5 and 6 exist:

1. Thursday, `leadTimeHours + prepLeadHours` before the meeting: the sweep queues a prep Action
   assigned to James's Assistant. `exponential runner` on James's machine claims the run and
   follows the `prep-leadership-weekly` skill: it reads Matrix, Granola and mail, and writes one
   **Project update** per project in scope, each dated and with its sources.
2. The run finishes. Exponential generates the agenda: the deterministic sections (items 1 to 4)
   plus each project card's latest update. It posts to Matrix.
3. If the runner never picked the run up, the agenda goes out on time with the deterministic half
   and a line saying the prep did not run.

## Item 5: a project's latest update on its agenda card

Most of this exists since [#1307](https://github.com/exponential-im/exponential/pull/1307)
(2026-12-10): `ProjectUpdate` rows with content, health, author and date, posted through
`projectUpdate.add`, shown on the Overview's Status card (CONTEXT.md, **Project update**). An
agent principal can already post one; its author is the Assistant's shadow user, so "who wrote
it" is answered. What is missing:

- **Sources.** An update written from a Matrix thread or a Granola meeting should say so, with
  links, so the room can check it. Add `ProjectUpdate.sources Json?`: an array of at most 8
  `{ label: string, url?: string }` (for example `{ label: "Matrix #leadership, 9 Dec", url }`).
  `projectUpdate.add` accepts it (zod-validated, http/https URLs only). The Status card renders
  them as links under the text. One migration.
- **CLI and MCP write path.** `exponential projects updates add --project <id> --health
  on-track|at-risk|off-track -m "<text>" [--source "label=url"]...` and `projects updates list`,
  so the runner's skill can post without curl. (CLI repo; regenerate `contracts/` if an agent
  tool calls the procedure.)
- **The agenda card shows it.** `loadProjectStates` also selects each project's latest update
  (`updates: { orderBy: { createdAt: "desc" }, take: 1 }`). `projectCardLines` adds a line under
  the next action: "Update 9 Dec, Aria: <first 200 characters>", the health as a dot, and the
  sources as links. An update older than the previous occurrence is shown with `warn` and "(before
  last meeting)", so a stale one never reads as this week's news. No update: no line. The one-line
  `detail` gets "updated 9 Dec" only, to stay one line.

Not in scope: generating updates on the server (CONTEXT.md: updates are posted, never generated
on page load).

### Tickets (item 5)

1. [ticket 1083](https://www.exponential.im/w/exponential/products/exponential/tickets/1083): `ProjectUpdate.sources`: schema, migration, `projectUpdate.add` input, Status card links.
   Tests: zod rejects non-http URLs and more than 8 sources; the card renders labels without URLs
   as text.
2. [ticket 1084](https://www.exponential.im/w/exponential/products/exponential/tickets/1084): latest update on agenda project cards: `loadProjectStates` select, `projectCardLines` line,
   staleness against the previous occurrence. Tests in `projectCard.test.ts` and
   `linked_projects.test.ts`, following the existing fixtures.
3. [ticket 1085](https://www.exponential.im/w/exponential/products/exponential/tickets/1085): CLI `projects updates add/list` with `--source` (exponential-cli repo). Depends on 1.

## Item 6: a prep run before the agenda

Decision: [ADR-0091](../adr/0091-ceremony-prep-run-before-the-agenda.md) (Proposed). Summary:
the ceremony names a prep Assistant and instructions; the occurrence sweep queues an Action for it
`prepLeadHours` before generation; generation waits for a `RUNNING` run for at most 2 hours,
never for a `QUEUED` one; a run that finishes pulls the agenda forward; a timeout is a fixed line
on the agenda.

### Slices (item 6)

1. **Ceremony prep settings** ([ticket 1086](https://www.exponential.im/w/exponential/products/exponential/tickets/1086)). `Ceremony.prepAssistantId`, `prepInstructions`, `prepLeadHours`;
   `CeremonyOccurrence.prepActionId @unique`. One migration. Router input with an access check
   (the caller may assign that Assistant, and its shadow user is a member of the workspace); a
   "Prep before the agenda" block in `CeremonyEditorDrawer`. Tests: router refuses an Assistant
   outside the workspace.
2. **Queue the prep Action** ([ticket 1087](https://www.exponential.im/w/exponential/products/exponential/tickets/1087)). In the hourly sweep (`sweepDueAgendas` or a sibling
   `sweepDuePrepRuns`), for each PLANNED occurrence within `leadTimeHours + prepLeadHours` with a
   prep Assistant and no `prepActionId`: create the Action (owner = the Assistant's owner,
   workspace = the ceremony's, description = instructions + occurrence link + the agenda's
   evidence window), set `prepActionId` in the same transaction, then assign through the same
   path `action.assign` uses so `enqueueAgentRunsForAssignees` starts the run. Idempotent on
   `prepActionId`. Tests: mocked Prisma, one Action per occurrence across two sweeps.
3. **The wait gate** ([ticket 1088](https://www.exponential.im/w/exponential/products/exponential/tickets/1088)). A pure `prepGate(run, dueAt, now)` returning `generate`, `wait` or
   `generate-with-notice(reason)`. `sweepDueAgendas` consults it before `generateAgenda`.
   `generateAgenda` takes the notice and prepends a fixed `prep_status` item (a new section type
   with no query, or a field on the snapshot rendered by `renderAgendaMessage`; prefer the
   snapshot field so it survives regeneration and never counts as an agenda item). Tests: the
   gate's table (no prep, finished, running inside and past the grace, queued, failed, timed out).
4. **Finish pulls the agenda forward** ([ticket 1089](https://www.exponential.im/w/exponential/products/exponential/tickets/1089)). In `services/agentRuns/finish.ts`, after the existing hook:
   if the run's Action is an occurrence's `prepActionId` and the occurrence is due and not
   circulated, call `generateAgenda` then `circulateAgenda`. Errors are reported, never thrown
   into the finish hook. Tests: finish of a prep run circulates once; finish of an ordinary run
   does nothing.
5. **Syntrofi switch-over** (not code here): set Leadership Weekly's prep Assistant and
   instructions, check `exponential runner install` on James's machine, delete the skill's
   `snapshot.sh` once items 1 to 4 are merged (Syntrofi ADR 0008).

Order: 1, 2, 3, 4. 3 and 4 can ship in either order once 2 exists. Item 5's tickets 1 and 2 are
independent of item 6 and should land first, so the prep run has somewhere useful to write.

## Open questions for James

- `prepLeadHours` default: 6 hours before generation (so Wednesday ~09:00 for a Thursday 15:00
  meeting with a 24-hour lead)? The runner only works while the laptop is awake.
- Grace for a running prep: 2 hours past the agenda's due time, or shorter?
- Should the prep Action be completed automatically when its run succeeds? ADR-0067 says the
  Assistant never completes Actions; the plan keeps that, so James clears one Action a week.
