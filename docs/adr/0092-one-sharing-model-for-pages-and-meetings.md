# One sharing model for Pages and Meetings

## Status

Accepted — 2026-12-14. Extends [ADR-0069](0069-invite-only-pages.md) and
[ADR-0080](0080-page-grants-are-additive.md) from Pages to Meetings. Changes one line of Meeting
visibility: attendance no longer opens a Meeting that is restricted.

## Context

A Page could be shared with named people and restricted to them. A Meeting could not: it was
visible to its owner, its Participants, and everyone who could see its project or workspace. A 1:1
or a hiring call filed in a workspace was readable by all of it, and the only lever was a
Restricted project. The page rules lived in the page resolver and the page router, so giving
Meetings the same control meant either copying them or moving them.

An audit of meeting reads for this change also found paths that did not go through the meeting
resolver at all (a contact's meeting list, a person's meeting history, a project's meetings, the
weekly digest, two Slack sends, draft extraction). They are fixed in the same change, because a
restriction is only as good as the weakest read.

## Decision

Pages and Meetings share one model, written once.

- **Placement** is the audience an item inherits from where it sits: its project, or its workspace
  when it has none. A Meeting adds attendance (its linked Participants). Each resolver reduces
  placement to two answers, `inheritedView` and `inheritedEdit`.
- A **grant** names one workspace member and a role (*viewer* or *editor*). It counts in every
  mode and adds to placement; it counts only while its holder belongs to the item's workspace.
- **Restricted** (`isInviteOnly`, "Restrict to people listed") drops placement. Only the owner and
  the grant holders get in. There is no workspace-admin escape hatch. "Only me" is a restricted
  item with no grants.
- Anyone who can edit may share. A non-owner changes or removes only the grants they added and may
  not make a workspace Viewer an editor. Only the owner restricts.

Where it lives:

- `services/access/sharing/grantRules.ts`: the rules, pure. `knowledgePageResolver` and
  `transcriptionResolver` fill a `SharedAccess` and ask it; neither restates a rule.
- `services/access/sharing/listViewers.ts`: who can see an item, for the Share list's headline.
- `services/sharing/grants.ts`: add, change, remove and list grants, over a `GrantStore` each
  resource supplies for its own table. `services/sharing/audience.ts`: the audience headline.
- `app/_components/sharing/ShareList.tsx`: the one Share list. The Page popover, the Meeting
  popover and the Add Meeting modal (a draft, sent with the create call) all render it.

Meeting specifics:

- `TranscriptionSession.isInviteOnly` and `TranscriptionSessionMember` mirror the page columns.
- **A restricted Meeting drops attendance too.** Being in the room does not let a Participant read
  the record once its owner restricts it; the owner shares it back with the people who should.
  Without this, "only me" would be false for any meeting with Participants.
- A restricted Meeting stays out of everything read by a wider audience: the workspace feed (past
  events are deleted when it is restricted), the weekly digest, ceremony agendas and auto-attach,
  outbound posts of its Decisions, and participant notifications.
- A Meeting that is the recording of a ceremony occurrence cannot be restricted, as a ceremony's
  notes Page cannot: the ceremony's people reach it from the occurrence.
- A personal Meeting (no workspace) is already its owner's only. Sharing is by workspace
  membership, so it takes no grants.

## Alternatives rejected

- **One polymorphic grant table** (`resourceType`, `resourceId`). One table instead of one per
  resource, but no foreign key or cascade, and a data migration of every existing page grant. The
  rules and operations are what needed unifying; the tables are cheap. A third shareable resource
  adds a table, a boolean, a resolver that fills `SharedAccess`, and a `GrantStore`.
- **Attendance keeps trumping restriction.** Keeps the old rule whole, but then a restricted
  Meeting leaks to whoever was added as a Participant, including by an importer matching emails.
- **A visibility enum on the Meeting** (private / project / workspace). Simpler to draw, but a
  second model beside Pages, and it cannot say "the project, plus one person".

## Consequences

- Grant holders are a new way into a Meeting, so every meeting read must go through
  `buildTranscriptionAccessWhere` or `getTranscriptionAccess`. Inline `userId` or project checks
  are wrong now, not just untidy.
- Sending a meeting to Slack and extracting draft actions now need edit access to the Meeting.
  Before, any workspace member who could reach the project could do both.
- Three gaps the first change left are closed. An Action created from a Meeting no longer shows
  the Meeting's title to someone who cannot see the Meeting (`hideUnviewableMeetings` nulls the
  back-link; the Action stays visible). `/session/[id]` and the recording redirect resolve an id
  only for a signed-in viewer who can see the Meeting, and are "not found" otherwise. The API-key
  screenshot upload, linking Actions to a Meeting and re-embedding a Meeting need edit access
  (`assertTranscriptionAccess`). An Action still carries its Meeting's id
  (`transcriptionSessionId`, `sourceId`); the id opens nothing by itself.
- A Decision's supersede chain is filtered too (`hideUnreadableDecisionChain`). A Decision from a
  restricted Meeting can supersede, or be superseded by, one that more people can read; each end
  of the chain is shown only to someone who may read that Decision.
