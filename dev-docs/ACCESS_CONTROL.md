# Access Control Architecture

This document describes how authorization works across the application. All access control logic is centralized in `src/server/services/access/`.

**Read this before** modifying any endpoint that checks permissions, membership, or ownership.

---

## Overview

Access to resources is determined through 5 distinct paths:

| Path | Model | Roles | Grants Access To |
|------|-------|-------|------------------|
| **Workspace membership** | `WorkspaceUser` | owner, admin, member, viewer | Projects, Actions, Views, Lists, CRM |
| **Team membership** | `TeamUser` | owner, admin, member | Projects, Actions, OKR Check-ins, Weekly Planning |
| **Project membership** | `ProjectMember` | (role field exists but unused) | Actions within the project |
| **Direct ownership** | `createdById` / `userId` | implicit owner | The specific resource |
| **Admin flag** | `User.isAdmin` | superadmin | Admin-only routes |

Additionally, projects have an `isPublic` flag that grants universal read access.

---

## Role Hierarchy

### Workspace Roles

```
owner (3)   → full control: delete workspace, manage all members/roles, edit settings
admin (2)   → manage members, edit workspace settings, edit all workspace resources
member (1)  → view workspace resources, edit own resources, assign
viewer (0)  → read-only access to workspace resources
```

### Team Roles

```
owner (2)   → full control: delete team, manage all members/roles
admin (1)   → manage members, edit team resources
member (0)  → view team resources, edit assigned resources
```

### Permission Mappings

Each permission requires a minimum role:

| Permission | Workspace Min Role | Team Min Role |
|------------|-------------------|---------------|
| `view` | viewer | member |
| `edit` | member | member |
| `delete` | owner | owner |
| `assign` | member | member |
| `manage_members` | admin | admin |
| `admin` | owner | owner |

---

## How Access is Resolved Per Resource

### Actions

A user can **view** an action if ANY of these are true:
1. They created the action AND it has no assignees
2. They own the agent that created it, and still belong to the action's workspace (see below)
3. They are assigned to the action
4. They are the project creator
5. They are a direct project member (`ProjectMember`)
6. They are a member of the project's team
7. The project is public

A user can **edit** an action if ANY of these are true:
1. They created the action
2. They own the agent that created it, and hold a write role in the action's workspace
3. They are assigned to the action
4. They can edit the project (see Projects below)

A user can **delete** an action if they created it, own the agent that created
it (at a write role in the action's workspace), or can edit its project. Being
assigned is not enough to delete.

Public visibility never grants edit or delete, and neither does a workspace
`viewer` role.

**An action with no project is personal.** Workspace membership grants nothing
on it by itself, whatever the role: only the creator, the owner of the agent
that created it, and the assignees reach it.

**The owner of an agent reaches what the agent created, inside the workspaces
they still belong to.** An External agent or an Assistant writes as its shadow
user (ADR-0049, ADR-0067), so `Action.createdById` is the shadow user, never
the person. Without this path a project-less, unassigned action an agent
created had one reader, the agent: its owner could not find it in search, open
it or complete it, while the agent's key, which the owner holds, could. That is
the delegation invariant upside down.

The path is scoped to the action's workspace (its own `workspaceId`, else its
project's), unlike the creator path:

| The owner's standing in the action's workspace | View | Edit / delete |
|---|---|---|
| `owner`, `admin`, `member`, or team-via-workspace | yes | yes |
| `viewer` | yes | no |
| not a member (removed, or never joined) | no | no |
| the action is in no workspace at all | yes | yes |

An agent leaves a workspace when its owner does (the membership cascades), and
this path leaves with them: owning the agent never reaches rows in a workspace
the owner is no longer in. Per row it is `hasAgentOwnerAccess` /
`canEditAsAgentOwner` on `getActionAccess`; in bulk it is one shared clause in
the three WHERE builders (`createdBy.externalAgentShadow.ownerId` plus
`buildWorkspaceAccessWhere` for reads, `buildWorkspaceWriteWhere` for writes).

Reaching an action is not the same as having it on your plate: Today, the Inbox
and `action.getAll` list what you created or are assigned to. So when an agent
creates an action with no project and no assignee, `createAction` assigns its
owner (`resolveAgentOwnerAssignee`, ADR-0049), provided the owner belongs to
the action's workspace. That is an ordinary assignment, not another access path.

An assignment is not workspace-scoped, though: an assignee keeps view and edit
whatever their standing in the workspace. So the assignment is withdrawn where
the owner's standing changes. `cascadeOwnerRemovedFromWorkspace`, which runs
when a person is removed from a workspace or demoted to `viewer`, also deletes
their `ActionAssignee` rows on the project-less actions their agents created
there (`unassignOwnerFromAgentActionsInWorkspace`). Afterwards the table above
decides again: a viewer reads, someone removed reaches nothing.

### Projects

A user can **view** a project if ANY of these are true:
1. They created the project (`createdById`)
2. They are a direct project member
3. They are a member of the project's team
4. They are a member of the project's workspace
5. The project is public

A user can **edit** a project if ANY of these are true:
1. They created the project
2. They are a direct project member (on a restricted project: `editor` or `admin` role only)
3. They are a member of the project's team (unrestricted projects only)
4. They hold a **write role** in the project's workspace: `owner`, `admin` or
   `member`, or team-via-workspace access (which resolves to `member`). A
   `viewer` gets view through workspace membership, never edit. On a
   restricted project only `owner`/`admin` qualify (the escape hatch).

A user can **create** a project with no workspace (it is their own), or in a
workspace where they hold a write role (`assertWorkspaceWriteRole`). The other
ids `project.create` takes are each checked against the caller before the
first write, so a refusal leaves nothing behind (see "Ids a write names"):

| Input | Rule | Helper |
|---|---|---|
| `teamId` | The caller belongs to the team | `assertTeamMembership` |
| `driId` | The DRI belongs to the project's workspace; with no workspace, only the caller | `assertAssignableDri` |
| `goalIds` | The caller may change every goal | `assertCanEditGoals` |
| `keyResultIds` | The caller may change every key result | `assertCanEditKeyResults` |
| `productId` | The product is in the project's workspace | `assertProductInWorkspace` (in the router) |

**Restricted projects** (`Project.isRestricted = true`): paths 3 and 4 above
are revoked — only the creator, explicit `ProjectMember`s, and workspace
owners/admins (escape hatch) retain access. Members of the owning team do
NOT keep access; add them as project members. `isPublic` overrides
restriction for view.

**External agents** (ADR-0049) reach a restricted project only as explicit
`ProjectMember`s — they are never workspace admins, so the escape hatch never
applies. `project.addMember` and `updateMemberRole` admit an agent's shadow user
when it is already a member of the project's workspace, its owner has access to
the project, and the role is `viewer`, or `editor` only if the owner can edit
(`assertAgentProjectMembership`); `removeMember` on a person also removes that
person's agents (`cascadeOwnerRemovedFromProject`), demoting a person to viewer
clamps their agents to viewer (`cascadeOwnerProjectRoleChanged`), and losing the workspace
(`externalAgent.revokeWorkspace`, `cascadeOwnerRemovedFromWorkspace`) drops the
agent's project memberships there (`revokeAgentProjectMembershipsInWorkspace`).
An agent joins a **workspace** only when its owner grants it, at role `member`, and the owner
must hold at least `member` there (`requireDelegableWorkspaces`). The owner can do this from
Settings → Agents (`externalAgent.grantWorkspaces`), from Invite Member
(`externalAgent.grantToWorkspace`) or while creating the workspace (`workspace.create`'s
`agentIds`); the last two share `grantAgentsWorkspace`.
**Guests** (project-only access): someone with a `ProjectMember` row in a
project but no workspace or team membership gets the synthesized `guest`
workspace role (`loadWorkspaceForUser`, `workspace.list`). A guest sees only
the projects they are a member of, is kept to `/w/<slug>/projects` by
`GuestRouteGuard`, and gets the workspace without its member roster or owner
email (`trimWorkspaceForGuest`). People outside a workspace become guests by
email through `projectInvitation.invite` (Members tab → "Invite by email"):
an address with an account is added at once; any other gets a
`ProjectInvitation` (role `editor` or `viewer`, never `admin`) and an email to
`/project-invite/<token>`. Accepting requires the signed-in email to equal the
invited one, ignoring case; the invitee can also decline it. Sign-up and
sign-in auto-accept matching pending invitations (`acceptPendingInvitationsForUser`), and invite-only installs admit
the address (`hasPendingInvitation`).

A project refusal is worded by `projectAccessDeniedError`: it names the account
(and its owner for an agent), the project and the missing access, so the person
reading it in a terminal knows what to grant. Use it instead of a bare
"Access denied" wherever a project decides.

### Meetings (TranscriptionSessions)

Resolver: `resolvers/transcriptionResolver.ts` — the single source of truth
for Meeting visibility (see also `CONTEXT.md` "Meeting visibility"). Use
`buildTranscriptionAccessWhere(userId)` for every bulk/aggregate read
(meetings list, weekly stats, related-meeting search, knowledge-chunk
semantic search via `KnowledgeService.search`'s `transcriptionViewerId`) and
`getTranscriptionAccess` + `canViewTranscription`/`canEditTranscription`
for per-row checks. Never write inline meeting permission logic in routers.

A user can **view** a meeting if ANY of these are true:
1. They created it (`TranscriptionSession.userId`)
1a. They hold a grant on it (`TranscriptionSessionMember`) and belong to its
   workspace — see "Sharing: grants and restriction" below
2. They are a linked Participant on it (`TranscriptionSessionParticipant.userId`)
   — attendance trumps project restriction: people who were in the meeting can
   always view it, even inside a restricted project they can't otherwise access
3. It is assigned to a project they can view (project access is authoritative —
   a workspace member without project access is denied)
4. It has no project and they are a member of its workspace (any role)

Paths 2 to 4 are the meeting's **placement**. A **restricted** meeting
(`isInviteOnly`) drops all three, attendance included: only paths 1 and 1a
remain, and there is no workspace-admin escape hatch (ADR-0092).

A user can **edit** a meeting if ANY of these are true:
1. They created it
1a. They hold an *editor* grant on it
2. It is assigned to a project they can edit
3. It has no project and they hold a non-`viewer` role in its workspace

Attendance (path 2 for view) never grants edit. Edit paths 2 and 3 are
placement too, so a restricted meeting is edited by its owner and its editor
grant holders only.

Sending a meeting to Slack and extracting draft actions from it need **edit**
(`TranscriptionProcessingService.verifyUserAccess`).

A write that attaches something to a meeting by id needs **edit** too, checked
with `assertTranscriptionAccess(db, userId, id, "edit")` (it loads the meeting,
404s when it is missing and returns the access columns). A workspace role or
an API key is not enough by itself. It guards `transcription.saveScreenshot`,
`action.linkActionsToTranscription` and `knowledgeChunk.ingestTranscription`.

**Back-links.** A row that points at a meeting is often visible to more people
than the meeting: an Action created from it is the common case. Pass such rows
through `hideUnviewableMeetings(db, userId, rows)` before you return them or
copy the meeting's title anywhere (`action.findBySource`, the Notion and
Monday pushes in `workflow.ts`). It nulls `transcriptionSession` on the rows
whose meeting the caller cannot view, in one query. Never select a meeting's
title through another entity without it.

A Decision from a meeting is readable exactly when the meeting is
(`decisionResolver`). Its supersede chain is the one place a Decision carries
another Decision's statement: pass rows through
`hideUnreadableDecisionChain(db, userId, workspaceId, rows)` before returning
`supersededBy` or `supersedes`, as the `decision` router does. A list read
that was handed the resolver's clause uses `hideDecisionChainOutside(db,
accessWhere, rows)` with that same clause.

**Links by id.** `/session/[id]` and `/redirect-recording-to-workspace/[id]`
resolve through `resolveMeetingRedirectPath`
(`services/meetings/meetingRedirectPath.ts`): signed out, missing and not
viewable are all "not found", so an id never reveals a workspace or project
slug. A new page or route that takes a meeting id must do the same.

A user can **create** a meeting where they could then edit it
(`transcription.createManualTranscription`, and the device recorder's
`transcription.startSession`):
1. In a project: they can edit the project. View is not enough, so a
   workspace `viewer` and a visitor to a public project are refused
2. Straight into a workspace, with no project: a non-`viewer` role there
3. With neither: always, the meeting is their own

### Sharing: grants and restriction (Pages and Meetings)

A Page and a Meeting are shared the same way (ADR-0092, building on ADR-0069
and ADR-0080). The rules are written once; do not restate them in a resolver
or a router.

| Piece | Where |
|-------|-------|
| The rules (pure): `canViewShared`, `canEditShared`, `canShareShared`, `canManageSharedAccess`, `canGrantSharedRole`, `canChangeSharedGrant` | `services/access/sharing/grantRules.ts` |
| Who can see an item, for the Share list: `listSharedViewers` | `services/access/sharing/listViewers.ts` |
| Add, change, remove, list grants: `shareWith`, `changeGrantRole`, `removeGrant`, `listGrantees`, `resolveGrantees`; `pageGrantStore`, `meetingGrantStore` | `services/sharing/grants.ts` |
| The audience headline: `describeAudience` | `services/sharing/audience.ts` |
| The Share list UI | `app/_components/sharing/ShareList.tsx` |

- **Placement** is what the item inherits from where it sits (project, or
  workspace; a meeting adds attendance). Each resolver reduces it to
  `inheritedView` / `inheritedEdit` in a `SharedAccess`
  (`knowledgePageSharedAccess`, `transcriptionSharedAccess`).
- A **grant** (`KnowledgePageMember`, `TranscriptionSessionMember`) names one
  workspace member as *viewer* or *editor*. It counts in every mode and adds
  to placement. It counts only while the holder belongs to the workspace.
- **Restricted** (`isInviteOnly`) drops placement. Owner and grant holders
  only; no admin escape hatch. No grants means "only me".
- Anyone who can edit may share. A non-owner changes only the grants they
  added and may not make a workspace Viewer an editor. Only the owner
  restricts.

Endpoints have the same names and shapes on both routers: `sharing`,
`setInviteOnly`, `invite`, `updateInvite`, `removeInvite` (`page.*`,
`transcription.*`). `transcription.createManualTranscription` also takes
`isInviteOnly` and `grants`, so the Add Meeting modal sets visibility with
the create call.

A restricted meeting must stay out of anything a wider audience reads. The
central guards: `recordActivity` (no feed event for a restricted meeting or
its decisions), `filterRecipientsByAccess` (meeting notifications),
`buildWorkspaceAudienceDecisionWhere` (ceremony records), the decision
outbound-post producer, ceremony auto-attach, and the `retro_actions` agenda
section. A new surface that lists
meetings to people other than the caller needs `{ isInviteOnly: false }`.

**To make another resource shareable:** add a grant table and an
`isInviteOnly` column, a resolver that fills `SharedAccess` and adds the grant
branch to its `build…AccessWhere`, and a `GrantStore`. Reuse everything else.

### Resources

A Resource is owned by the person who saved it (`Resource.userId`), and **every write stays with
the owner**: describing, moving, archiving, deleting, pinning, re-indexing and changing read
state all go through `scopedRows()` in `src/server/api/routers/resource.ts`. The one exception is
**unfile**, which anyone who can edit the Project may do.

Reading has one more path. **Filing shares** ([ADR-0082](../docs/adr/0082-resource-filed-under-a-project-is-shared-with-it.md)):
a user can **view** a Resource if ANY of these are true:

1. They own it
2. It is filed under a Project, and all of:
   - it sits in that Project's workspace (filing sets this)
   - they reach the Project by a membership path (`buildProjectInsiderWhere`: creator, Project
     member, team or workspace member when unrestricted, workspace owner/admin when restricted).
     A public Project's `isPublic` flag is **not** enough
   - its owner still belongs to the Project's workspace, directly or through a team

The rule lives in `resolvers/resourceResolver.ts` (`buildSharedResourceWhere`) and the router's
`visibleRows()`. It applies to `resource.get`, `resource.identities`, `resource.list` when a
`projectId` is given, and the Knowledge search (`resourceSharedWithViewer`), which restates it in
SQL against the live Resource row. Every other list (the Knowledge page, the Reading list) is the
caller's own. Read state is never returned for a Resource the caller does not own.

An **agent principal** gets none of path 2: it works on its owner's rows in the workspaces
delegated to it (ADR-0079). Callers pass `resourceSharedWithViewer` only for a person.

### Workspaces

Access is based on `WorkspaceUser` membership and role. See the permission mapping table above.

### Teams

Access is based on `TeamUser` membership and role. See the permission mapping table above.

### Goals and Key Results

A user can **view** a goal (objective) if they created it, are its DRI, or are
a member of its workspace at any role (`verifyGoalAccess` in `goalService`).
Key results follow their objective's workspace. Commenting on a goal uses the
same gate.

A user can **change** a goal or a key result by where the row lives. The rule
is `assertCanEditGoal` / `assertCanEditKeyResult` in
`resolvers/goalResolver.ts`, and every write goes through it (goal edits,
status, parent, icon, progress and health overrides, health-bearing updates,
delete; key result create, update, check-in, delete, project and feature
links; and the Assistant's `mastra.*` OKR callbacks):

| Where the row lives | Who may change it |
|---|---|
| In a workspace | Anyone holding a write role there: `owner`, `admin`, `member`, or team-via-workspace. A `viewer` may not, **even on a row they created or are the DRI of**. Neither may someone who has left the workspace |
| Personal (no workspace) | Its owner; for a goal, also its DRI |

Being named on a row is not a way around a read-only seat: making a viewer the
DRI of every goal would otherwise turn a free seat into a contributor. Some
callbacks keep a narrower rule on top (the `mastra.*` update, delete and
check-in callbacks still require the caller to own the row), but none is wider.

A refusal is NOT_FOUND for someone with no standing on the row, and FORBIDDEN
for someone who can see it and may only read.

Filing a goal into a workspace (create, or move) needs a write role there
(`assertCanPlaceGoalInWorkspace`). A key result always takes its objective's
workspace; `mastra.createOkrKeyResult` ignores the workspace the tool
forwards.

Creating a goal also checks the two ids it names (`assertGoalCreateRefs` in
`goalService`, shared by `goal.createGoal` and the `createGoal` service the
Assistant uses): the DRI must belong to the goal's workspace, or be the caller
on a personal goal (`assertAssignableDri`), and the caller must be able to
edit the project it links.

**Linking a project to a key result needs both sides**: the caller may change
the key result, and can edit the project. Removing the link needs the same.
That holds for one project (`okr.linkProject`, `okr.unlinkProject`,
`mastra.linkProjectToKeyResult`, `mastra.unlinkProjectFromKeyResult`) and for
the batch form, `okr.updateLinkedProjects`, which checks every link it adds or
removes (`assertCanEditProjects`). A link that stays is not re-checked: the
modal posts the full set on every save, and a link someone else made, to a
project this caller cannot edit, must not block the rest.

### OKR Check-ins

Team-based access. All team members can view and participate. Only the facilitator, team owner, or team admin can start/complete meetings.

### Ids a write names

Being allowed to write a row does not make every id in the input yours to use.
An id the input names is a second access question, and it is answered against
the caller before anything is written:

| The input names | Ask | Helper |
|---|---|---|
| A workspace to file into | Write role there | `assertWorkspaceWriteRole` |
| A team | The caller is in it | `assertTeamMembership` |
| A person (assignee, owner, DRI) | They could already read the row | `assertAssignableUser`, `assertAssignableDri` |
| A project to link | The caller can edit it | `canEditProject`, `assertCanEditProjects` |
| A goal or key result to link | The caller may change it | `assertCanEditGoal(s)`, `assertCanEditKeyResult(s)` |
| An epic, feature, cycle or scope | It is in the same workspace | `assertWorkspaceScopedRefs` |

Two things go wrong when one is skipped. The write reaches something the
caller cannot otherwise touch: a project filed under a team they are not in, a
link planted on someone else's goal. And it opens a read: the row's `include`
returns the pointed-at row's fields, so naming an arbitrary user as DRI reads
their name and email back.

A person named on a row is refused with NOT_FOUND, so the answer does not
confirm that an id is a real user. A batch of ids is refused as a whole.

### Gateway-only procedures

`mastra.recordChannelSummary` (ADR-0023) is called by the chat gateway, not by
a person or an agent tool. It routes a summary by its `ChannelLink` into that
link's workspace feed, under the link creator's name, and never looks at who
sent it. So the gate is the credential: `isGatewayCredential(ctx.tokenType)`
in `principal.ts` admits only a `whatsapp-gateway`, `telegram-gateway` or
`matrix-gateway` JWT. Those are minted server-side for the person who
connected the gateway and handed to the gateway directly; a cookie session, an
API token, an agent key and Zoe's agent-context JWT are all refused. The user
the gateway token names is not checked against the link's workspace: the
gateway is the trusted party and the link decides where a summary goes.

---

## Usage Guide

There are three ways to use the access control service, depending on the situation.

### 1. Middleware Approach (preferred for new endpoints)

Chain middleware onto tRPC procedures. Access is checked before the handler runs.

```typescript
import { requireActionAccess, requireWorkspaceMembership } from '~/server/services/access';

// Check action edit access (reads action ID from input.id)
update: protectedProcedure
  .input(z.object({ id: z.string(), name: z.string() }))
  .use(requireActionAccess('edit'))
  .mutation(async ({ ctx, input }) => {
    // Access already verified - ctx.actionAccess available
    return ctx.db.action.update({ where: { id: input.id }, data: { name: input.name } });
  }),

// Check workspace membership (reads workspace ID from input.workspaceId)
list: protectedProcedure
  .input(z.object({ workspaceId: z.string() }))
  .use(requireWorkspaceMembership('view'))
  .mutation(async ({ ctx, input }) => {
    // Access verified - ctx.workspaceAccess available
  }),
```

Available middleware factories:
- `requireActionAccess(permission, idField?)` — checks action access via `input.id`
- `requireWorkspaceMembership(permission, workspaceIdField?)` — checks workspace membership via `input.workspaceId`
- `requireTeamMembership(permission, teamIdField?)` — checks team membership via `input.teamId`
- `requireProjectAccess(permission, projectIdField?)` — checks project access via `input.projectId`
- `requireAccess(resourceType, permission, idField?)` — generic, delegates to `AccessControlService`

### 2. Service Approach (for complex/conditional checks)

Use the `AccessControlService` directly when you need conditional logic or the result.

```typescript
import { AccessControlService } from '~/server/services/access';

const service = new AccessControlService(ctx.db);
const result = await service.canAccess({
  userId: ctx.session.user.id,
  resourceType: 'action',
  resourceId: input.id,
  permission: 'edit',
});

if (!result.allowed) {
  throw new TRPCError({ code: 'FORBIDDEN', message: result.reason });
}
// result.accessPath tells you HOW access was granted (e.g. "owner", "team:admin", "assignee")
```

### 3. Resolver Approach (for Prisma WHERE clauses in bulk queries)

When fetching lists of resources, use `buildActionAccessWhere()` to scope the query.

**`buildActionAccessWhere` is a READ clause.** It admits public-project
outsiders and workspace viewers, so it must never scope a write. For
`updateMany` / `deleteMany`, or for choosing the rows a write will touch, use
the write mirrors:

| Builder | Mirrors | Use for |
|---------|---------|---------|
| `buildActionAccessWhere(userId)` | `canViewAction` | lists, search, lookups |
| `buildActionEditWhere(userId)` | `canEditAction` | bulk updates, assign/unassign |
| `buildActionDeleteWhere(userId)` | `checkActionPermission(…, "delete")` | bulk hard delete |
| `buildProjectEditWhere(userId)` | `canEditProject` | candidate projects for a write |

`src/server/services/access/__tests__/actionWriteWhere.test.ts` property-tests
all three builders against their per-row checks, using `matchesWhere` from
`src/test/prismaWhere.ts`. If you add a path to one side, add it to the other.

```typescript
import { buildActionAccessWhere } from '~/server/services/access';

const actions = await ctx.db.action.findMany({
  where: {
    ...buildActionAccessWhere(ctx.session.user.id),
    status: { notIn: ['DELETED', 'DRAFT'] },
    projectId: input.projectId,
  },
});
```

You can also use individual resolvers for specific checks:

For workspace-scoped **reads**, `assertWorkspaceMembership(db, userId, workspaceId)`
throws `FORBIDDEN` for non-members and admits every role, `viewer` included. Never
put it alone in front of a write.

For workspace-scoped **writes**, membership alone is not enough — `viewer` is a
read-only role. Use `assertWorkspaceWriteRole` (owner/admin/member pass; viewer,
guest and non-member get `FORBIDDEN`) rather than re-checking `role` inline:

```typescript
import { assertWorkspaceWriteRole } from '~/server/services/access';

await assertWorkspaceWriteRole(ctx.db, ctx.session.user.id, workspaceId);
```

The product plugin wraps this as `assertWorkspaceAccess(db, userId, workspaceId, level)`
with a required `"view" | "edit"` level (and the same on its `load*WithAccess`
helpers); every mutation there passes `"edit"`.

```typescript
import { getProjectAccess, hasProjectAccess, canEditProject } from '~/server/services/access';

const access = await getProjectAccess(ctx.db, userId, projectId);
if (!hasProjectAccess(access)) { /* no access */ }
if (!canEditProject(access)) { /* can't edit */ }
// access.teamRole, access.workspaceRole available for fine-grained decisions
```

---

## Adding Access Checks to a New Endpoint

1. **Determine the resource type** — what is being accessed? (action, project, workspace, team)
2. **Determine the permission** — what operation? (`view`, `edit`, `delete`, `assign`, `manage_members`)
3. **Choose the approach**:
   - Single resource by ID → use **middleware** (`.use(requireActionAccess('edit'))`)
   - Conditional/complex logic → use **service** (`AccessControlService.canAccess()`)
   - Bulk query → use **resolver** (`buildActionAccessWhere()`)
4. **Import from** `~/server/services/access` (the barrel index)

### Example: Adding a new action endpoint

```typescript
// In src/server/api/routers/action.ts
import { requireActionAccess } from '~/server/services/access';

archive: protectedProcedure
  .input(z.object({ id: z.string() }))
  .use(requireActionAccess('edit'))  // Checks access before handler runs
  .mutation(async ({ ctx, input }) => {
    return ctx.db.action.update({
      where: { id: input.id },
      data: { status: 'DELETED' },
    });
  }),
```

---

## Key Files

| File | Purpose |
|------|---------|
| `src/server/services/access/index.ts` | Public API — import everything from here |
| `src/server/services/access/types.ts` | Permission types, role hierarchies, permission mappings |
| `src/server/services/access/AccessControlService.ts` | Main service with `canAccess()` entry point |
| `src/server/services/access/middleware.ts` | tRPC middleware factories |
| `src/server/services/access/resolvers/workspaceResolver.ts` | Workspace membership lookup |
| `src/server/services/access/resolvers/teamResolver.ts` | Team membership lookup |
| `src/server/services/access/resolvers/projectResolver.ts` | Multi-path project access resolution |
| `src/server/services/access/resolvers/resourceResolver.ts` | Resources shared through a Project: `buildSharedResourceWhere()`, `listSharedResourceProjectIds()` |
| `src/server/services/access/resolvers/transcriptionResolver.ts` | Meeting access: `getTranscriptionAccess()`, `buildTranscriptionAccessWhere()` / `buildTranscriptionEditWhere()`, `listTranscriptionViewers()`, `assertTranscriptionAccess()`, `hideUnviewableMeetings()` |
| `src/server/services/access/sharing/grantRules.ts` | The one sharing model for Pages and Meetings (ADR-0092): pure grant and restriction rules |
| `src/server/services/sharing/grants.ts` | Grant operations over a per-resource `GrantStore` |
| `src/server/services/access/resolvers/actionResolver.ts` | Action access + `buildActionAccessWhere()` (read) / `buildActionEditWhere()` / `buildActionDeleteWhere()` (write) |
| `src/server/services/access/resolvers/goalResolver.ts` | Goal and key result write rule: `assertCanEditGoal()`, `assertCanEditKeyResult()`, and their batch forms for ids a write names |
| `src/server/services/access/assignability.ts` | Who may be named on a row: `assertAssignableUser()`, `assertAssignableDri()`, `canAssignToUnscopedAction()` |
| `src/server/services/access/principal.ts` | Person, agent, or agent acting for a person: `resolvePrincipal()`, `isPersonCredential()`, `isGatewayCredential()` |

---

## What a Workspace Viewer Can Still Write

`viewer` is the read-only workspace role, and on the Team plan a viewer is a
free seat, so "a viewer cannot write" is a billing rule as well as an access
rule. Checked in November 2026 (tickets daring.haze and sage.blade). These are
the writes a workspace viewer can still make by an existing rule:

| Write | Why it is allowed | Rule |
|---|---|---|
| Edit an action they created or are assigned to (including its tags) | The creator and assignee paths do not look at the workspace role | "Actions" above |
| Edit a page they own, or one they were granted `editor` on (and its databases and rows) | Ownership and a per-page grant outrank the inherited workspace role | `canEditKnowledgePage` |
| Comment on a page they can view, and resolve or reopen its threads | View access is the commenting gate for pages | `pageComment.ts` |
| Comment on a goal they can view; comment on a key result they own | View access is the commenting gate for goals | `createGoalComment`, `okr.addGoalComment`, `okr.addKeyResultComment` |
| Edit, and file meetings into, a project they created, are a direct member of, or reach through the project's team; delete one they created | A grant on the project itself outranks the inherited workspace role | `canEditProject`, "Projects" above |
| Edit or delete a meeting they created | The creator path does not look at the workspace role | "Meetings" above |
| Edit or delete their own comments | Authorship | n/a |
| Their own notes, favourites, sidebar layout and default workspace | Personal data, not workspace content | n/a |

Feature comments, by contrast, refuse a viewer. Whether comments and the
creator, assignee and per-page or per-project grant paths should stay open to
a free seat is a product decision, not something to change in passing.

Goals and key results are **not** on this list: a viewer who created one, or
is its DRI, cannot change it (see "Goals and Key Results").

Everything else that creates or changes workspace content must go through
`assertWorkspaceWriteRole` (or a wrapper that delegates to it, such as
`canEditProject`, `assertCanEditGoal` or `requireWorkspaceMembership("edit")`).
A new mutation that only asserts membership, or view access, lets a viewer
write; one that takes a `workspaceId` and checks nothing lets anyone write.

### Known gaps

The second pass (ticket sage.blade) closed the viewer paths listed here after
the first: `project.create` and `mastra.createProject`, which checked nothing
about the workspace they were given; the writes gated on view access or bare
membership; and the goal and key result writes that ownership, or any
membership, was enough for. Add a line here when a new one is found, and
remove it when its path is fixed.

Found while fixing the create paths (ticket calm.daisy) and not yet fixed
(ticket blue.flask). One is a viewer path; the rest are ids a write names
(see "Ids a write names"), on the update twins of the create paths that are
now checked:

- `channelLink.link` and `channelLink.unlink` (`channelLinkService`) ask for
  bare membership, so a `viewer` can link a channel to the workspace and
  unlink one.
- `project.update` writes `driId`, `goalIds` and `keyResultIds` as given, and
  moves the project to any `workspaceId` without asking for a write role in
  the workspace it lands in. `project.create` checks all four.
- `project.assignToTeam` connects any `teamId`.
- `goal.updateGoal` (`goalService.updateGoal`) writes `driUserId` and the
  project links (`projectId`, `projectIds`) as given.
- `okr.create` and `okr.update` write a key result's `driUserId` as given.

The update paths need one decision the create paths did not: the forms post
every field on every save, so a check must cover only what the call changes,
as `okr.updateLinkedProjects` does, or an existing link to something the
caller cannot edit would block every save.

---

## Migration Status

The centralized service is in place. Routers are being incrementally migrated:

- [x] `action.update` — uses `getActionAccess` / `canEditAction`
- [x] `action.getProjectActions` — uses `getProjectAccess` / `hasProjectAccess`
- [ ] `action.getAll` — still uses inline creator/assignee check (should use `buildActionAccessWhere`)
- [ ] `action.getKanbanActions` — still creator-only (should include assignee/team access)
- [ ] `workspace.ts` — still uses inline role checks
- [ ] `team.ts` — still uses inline role checks
- [x] `project.ts` — writes use `canEditProject` / `canManageProjectMembers`; `create` uses `assertWorkspaceWriteRole` for the workspace it files into and checks the team, DRI, goals and key results it names; `updateDates` is edit, not view. `update` and `assignToTeam` still write the ids they name unchecked (see "Known gaps")
- [x] `goal.ts`, `goalService.ts`, `goalUpdate.ts` and the OKR plugin's `keyResult.ts` — every write uses `assertCanEditGoal` / `assertCanEditKeyResult`; reads and comments use `verifyGoalAccess` or an inline membership lookup
- [x] `pipeline.ts` `create`, `knowledgeChunk.ts` `ingestTranscription` / `deleteForSource` — `assertWorkspaceWriteRole`
- [x] `transcription.ts` `createManualTranscription` / `startSession` — `canEditProject` for a project, `assertWorkspaceWriteRole` for a bare workspace
- [x] `workspaceScheduling.ts` `createMeeting` / `cancelMeeting` — `requireWorkspaceMembership("edit")` (the router's own `assertNotViewer` also still refuses viewers on every procedure, reads included)
- [x] `view.ts` / `list.ts` — every write uses `assertWorkspaceWriteRole` (reads still use an inline membership lookup)
- [x] `crmContact.ts` / `crmOrganization.ts` — every write uses `assertWorkspaceWriteRole` (reads still use an inline membership lookup)
- [x] `tag.ts` — `create`, `update`, `setTicketTags`, `setFeatureTags` and `setEntityTags` (ticket, feature, epic) use `assertWorkspaceWriteRole`; tagging an action follows the action edit rule
- [x] `mastra.ts` CRM callbacks (`createCrmContact`, `createFullCrmContact`, `updateCrmContact`, `addCrmInteraction`, `createCrmOrganization`) — need a write role; the workspace they write to comes from `resolveWritableWorkspace`, whose fallback never picks one the user only views and finds one reached only through a team
- [x] `mastra.ts` project and OKR callbacks — `createProject` and `bulkCreateStructure` use `assertWorkspaceWriteRole`; `updateProject` uses `canEditProject`; the objective and key result callbacks use `assertCanEditGoal` / `assertCanEditKeyResult`; `unlinkProjectFromKeyResult` also needs `canEditProject`, as `okr.unlinkProject` does
- [x] `mastra.ts` `recordChannelSummary` — gateway credential only (`isGatewayCredential`)
- [ ] `okrCheckin.ts` — still uses inline team membership checks
- [x] `epic.ts` — reads use `assertWorkspaceMembership`; writes use `assertWorkspaceWriteRole` (delete also needs admin+ or epic owner)
- [x] `document.ts` — reads use `assertWorkspaceMembership`; create/ingest/delete use `assertWorkspaceWriteRole`
- [x] `sprintAnalytics.ts` — every procedure, including the API-key ones, checks the caller's membership of the target workspace (a list's own workspace for `listId` inputs); `captureDailySnapshot` uses `assertWorkspaceWriteRole`
- [x] product plugin (`src/plugins/product/server/routers/`) — `assertWorkspaceAccess(..., "view" | "edit")`; every mutation passes `"edit"`
