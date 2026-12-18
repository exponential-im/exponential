# Comments: one block for every entity

Tickets, Features, Scopes, Insights, Actions, Goals, Pages and Decisions all take comments. They share one UI. Read this before you add comments to a new entity, or change how comments look or behave.

## The rule

**Do not build a comment UI for one entity.** Write the entity's data hook and render the shared section. The header, the filter, the comment cards, in-place editing, delete, mentions and the composer then match every other surface, and a fix to one fixes all.

## The pieces

| Piece | File | What it owns |
| --- | --- | --- |
| `ActivitySection` | `src/app/_components/shared/ActivitySection.tsx` | The whole section: collapsible header, All / Comments / Changes filter, timeline. **Render this.** |
| `ActivityTimeline` | `src/app/_components/shared/ActivityTimeline.tsx` | Feed plus composer, without the header. Use it only when a surface draws its own header. |
| `ActivityFeed` | `src/app/_components/shared/ActivityFeed.tsx` | The list: comment cards, update threads, audit-event rows. |
| `CommentThread` | `src/app/_components/shared/CommentThread.tsx` | One comment card: avatar, time, "(edited)", edit and delete for the author. |
| `CommentInput` | `src/app/_components/shared/CommentInput.tsx` | **The** comment editor: Markdown toolbar, Write / Preview, @mention, image paste. Used to write a new comment and, with `editing`, to edit one in place. `submitLabel` names the send button ("Reply", "Add note"); `header` puts a row (a mode switch) inside the frame. |
| `InlineCommentComposer` | `src/app/_components/shared/InlineCommentComposer.tsx` | The quiet one-line "Add a comment…" row that opens into `CommentInput`. |
| `UseActivityReturn` | `src/app/_components/shared/activityTypes.ts` | The contract between an entity's hook and the section. |

## Add comments to a new entity

1. **Table.** `<Entity>Comment` with `body` (Markdown, ADR-0017), `createdById`, timestamps, and a cascade from the entity. `DecisionComment` is the smallest example. Add threading columns (`threadId`, `parentId`, `quotedText`, `resolvedAt`) only when the entity has a stored doc that comments anchor to, as Pages and Features do.
2. **Router.** `list`, `create`, `update`, `delete`. Copy `src/server/api/routers/decisionComment.ts`.
   - Gate reads and writes through the entity's access resolver. Never write an inline permission check.
   - Whoever can view the entity can comment.
   - `update` and `delete` are author-only. `update` also re-checks view access.
3. **Mentions.** Add an `emit<Entity>CommentMention` adapter in `src/server/services/notifications/emit/mentionAdapters.ts` and call it through `emitAfterResponse`. Pass `previousContent` on an edit so nobody is notified twice. If the entity can be hidden from some workspace members, put its id on `MentionSubject` and gate recipients in `filterRecipientsByAccess` (`pageId` and `decisionId` do this).
4. **Hook.** `use<Entity>Activity` in `src/hooks/`, returning `UseActivityReturn`. Copy `useDecisionActivity.ts` (comments only) or `useTicketActivity.ts` (comments plus audit events).
5. **UI.** `<ActivitySection activity={activity} />`.
6. **CLI, SDK, MCP.** These live in other repos. File a ticket for them.

## Choices a surface makes

- `composer="full"` (default): the always-open editor. For work items: tickets, features, insights.
- `composer="inline"`: the one-line row. For surfaces read like a document: pages, decisions.
- `withFilter={false}`: for a feed that holds comments only. Decisions use it, because their changes are shown in the History section and a "Changes" view would always be empty.
- `resetKey`: pass the entity id when the surface swaps entities without unmounting, so a half-typed comment does not follow the reader.

## Things to keep true

- Comment bodies are Markdown. Mentions are stored as `@[Name](userId)` and shown as `@Name` while writing.
- Editing in place uses `CommentInput`. Never a bare `<Textarea>`.
- Every box that posts into a feed (a comment, a reply, a note, a status update) is one framed composer: toolbar on top, text in the middle, and a footer with the hint on the left and the buttons at the bottom right, inside the frame. `CommentInput` draws it; an update box that is not a comment draws it with `MarkdownInput`'s `actions` (and `header`) props. Never put the send button on the toolbar row, and never build a note or comment box from a `Textarea` and a button.
- A comment never changes what the entity says. It needs no record-integrity rule (ADR-0071).

## Known gaps

- The OKR drawer (`OkrDetailDrawer`) still draws its own feed.
- Each entity has its own comment table and router. There is no shared server-side comment service.
