# Invite-only pages

## Status

Accepted — 2026-10-09. Supersedes the "No separate private/personal-page concept in v1" line of
[ADR-0033](0033-knowledge-pages.md). Its other visibility rules are unchanged.

Amended 2026-12-03: a ceremony can make its pages private to its participants (see the
amendment at the end).

Partly superseded by [ADR-0080](0080-page-grants-are-additive.md) (2026-11-09): invitees are now
grants that count in every mode, and anyone who can edit a page may share it. The lines marked
below no longer hold; the rest stands.

## Context

A Page's visibility followed its placement: a project-linked Page took its Project's rules, and a
project-less Page was visible to the whole workspace. The only way to share a Page with two
colleagues was to create a restricted project for it. That is heavy, and it still lets workspace
owners and admins in through the restricted-project escape hatch. People asked for "share this page
with you and Praj, without making it public", and the only thing the Share popover offered was
publishing it to the web.

## Decision

A Page can be **invite-only** (`KnowledgePage.isInviteOnly`). An invite-only Page is visible to its
owner and to the people invited to it (`KnowledgePageMember`, role `viewer` or `editor`). Nobody else
can see it. *(ADR-0080: those rows are now grants on any page; invite-only only drops the
inherited audience.)*

- **No admin escape hatch.** Workspace owners and admins can't see an invite-only Page they weren't
  invited to. "Private" means private.
- **Project placement grants nothing.** An invite-only Page may stay in a project for organisation,
  but project membership doesn't give anyone access to it.
- **Workspace members only.** Invitees must belong to the Page's workspace when invited, and access
  ends when they leave it. The invite row stays, but it no longer grants anything. There are no
  outside guests.
- ~~**The owner manages sharing.**~~ *Superseded by ADR-0080: editors share; the owner alone
  restricts, publishes a restricted page, and changes other people's grants.* Only the owner switches invite-only on or off, invites or removes
  people, and publishes an invite-only Page to the web. An invited editor can edit the content, but
  can never make the page more visible than the owner chose.
- **Sub-pages keep their own access.** Nothing is inherited through `pageLink`s. A page can have
  several parents, and the link graph allows cycles. Instead, from an invite-only page the owner can
  "Apply to sub-pages": a one-off action that makes the linked sub-pages they own invite-only and
  adds this page's invitees to them. It only adds people; it never removes anyone's access.
- **Shared surfaces can't be invite-only.** A Workspace update's body and a ceremony occurrence's
  notes page stay visible to the people they're for. *(Amended 2026-12-03: a ceremony's notes page
  is invite-only when the ceremony is private to participants. See the amendment below.)*
- **Copies don't widen access.** Duplicating an invite-only Page creates an invite-only copy. The
  person who duplicated it owns the copy, and it has no invitees.

The rule lives in the page access resolver (`getKnowledgePageAccess`,
`buildKnowledgePageAccessWhere`, `listKnowledgePageViewers`). Every read path goes through it,
including semantic search (`pageViewerId`, fixed first in #864), favourites, feature-linked pages and
mention notifications. Invitees get a `page_shared` notification.

## Considered options

- **Admins see invite-only pages too**, matching restricted projects. Rejected: users read
  "invite-only" as private, and an admin who needs a page can be invited.
- **Sub-pages inherit the parent's invitees live.** Rejected: a page can have several parents and
  the link graph allows cycles. Checking access would mean walking the graph on every read, and
  which parent wins would be arbitrary.
- **Guests from outside the workspace.** Deferred. It needs guest accounts and workspace scoping in
  navigation, and it is a much bigger change than sharing within a team.
- **A per-page restricted project, created automatically.** Rejected: it clutters the project list,
  and the admin escape hatch would still apply.

## Amendment: a ceremony's pages can be private to its participants (2026-12-03)

### Context

A ceremony makes two pages for each occurrence: the notes canvas (`notesPageId`) and, on request,
the pre-read (`agenda.preReadPageId`). Both follow their placement: the ceremony's one project, or
the workspace. Some meetings are not for the whole workspace, for example a lead's weekly meeting
with a manager. Their pre-read lists risks, people and open decisions that only the participants
should read. The rule above kept the notes canvas visible to everyone, and nothing kept a pre-read
private.

### Decision

A ceremony can be **private to participants** (`Ceremony.privateToParticipants`, off by default).
While it is on:

- **The ceremony's pages are invite-only.** The notes canvas and the pre-read of every occurrence,
  past ones included. A new page is created invite-only, in the same write, so the ceremony's project
  or workspace never sees it.
- **The audience is the participants and the owner.** Participants are the explicit participants
  plus the members of the ceremony's team (`resolveParticipantUserIds`). Each gets an `editor`
  grant, because participants write in the notes during the meeting.
- **The audience follows the ceremony.** Adding a participant adds a grant on every page. Removing
  one, or a team change, removes the grants of the people who left the audience. Agenda generation
  re-applies the rule to its occurrence's pages, so a team change reaches new pages too.
- **Only the ceremony owner changes the audience.** Switching the setting either way, and, while it
  is on, changing the owner, the team or the participants. A workspace admin is no exception, and
  neither is a definitions import. "Private" means private.
- **Set on the ceremony, not on the page.** The page's own invite-only switch is refused on a notes
  canvas in both directions. A pre-read page keeps its switch, as before, but the next agenda
  generation or ceremony edit applies the ceremony's setting again.
- **Turning it off** makes the pages follow their placement again. Grants stay: they only add
  access (ADR-0080).

The rule lives in `src/server/services/ceremonies/pageAccess.ts`. It only sets the page flag and
the grants. Access is still decided by the page resolver.

### Not covered

The agenda snapshot is stored on the occurrence and shown on the occurrence page. Ceremony and
occurrence reads are checked against workspace membership. So a private ceremony's agenda items
are still visible to workspace members who open the occurrence page. The same holds for agenda
notifications, the Matrix post and the project's ceremony list. Making the occurrence itself
private is a separate change.

### Considered options

- **A feature flag or an admin switch.** Rejected: a flag decides who gets a feature, not who can
  read a record. An admin switch would add the escape hatch this ADR rejects.
- **Make each page invite-only by hand.** Rejected: there is a new page every occurrence, and
  someone would forget one.

