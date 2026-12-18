---
title: Meetings
description: Every recorded, imported or hand-written meeting in one place, with a summary, the actions and decisions it produced, and who was there
section: meet
order: 1
icon: IconMicrophone
updated: 2026-12-18
---

A meeting is a conversation that happened: its transcript, an AI summary, the people who took part, and what came out of it. Meetings arrive from Fireflies automatically or you add them by hand, and each one can be turned into actions in a project and decisions in the Decision Log. A future booking is a scheduled meeting, made with **Schedule meeting**, and is a different thing.

![The Meetings page](/doc-assets/meetings.png)

## Where to find it

[**Tools → Meetings**](/go/meetings) in the sidebar, or [Meetings](/meetings) across all your workspaces. Each meeting opens on its own page.

## How to read the list

The header counts this week's meetings and the actions extracted from them. Tabs filter the list: **All**, **Mine** (meetings you own or attended), **1:1s**, **Customer**, **Internal**, **Archive**, and **Activity** (what Fireflies has sent recently). Search the box above the list for transcripts, people and topics, or narrow by ceremony.

Each card shows the date, duration, participants and the linked project, with two shortcuts: **Assign to project** (or the project's name once it has one) and **Show AI summary**.

## How to add a meeting by hand

Use this for meetings Fireflies did not record: pasted notes, a transcript from another tool, a call you took on paper.

1. Click **Add Meeting**.
2. Fill in **Title** and **Meeting Date**; a **Description** is optional.
3. Paste the **Transcript**, or write **Notes** (Markdown), or both.
4. Add **Participants** (teammates, CRM contacts, or new people by name and email), pick a **Project**, and link a **Ceremony** occurrence or **Features** if the meeting belongs to one.
5. Drop **Images** to attach screenshots or photos; they appear on the meeting's Screenshots tab.
6. Save. The meeting appears in the list and Zoe writes a summary when you open it.

## How to work with one meeting

![A meeting page: summary, actions, participants and links](/doc-assets/meeting-detail.png)

A meeting page has five tabs and a side rail.

- **Summary** — the AI summary (**Copy**, **Edit**, **Regenerate**), then two blocks: **Actions**, which lists the meeting's actions, and **Product features**, where **Ideate Features** proposes features for a product.
- **Notes** — the notes people wrote for the meeting, in Markdown. People who can edit the meeting can add or edit them here.
- **Transcript** — the full, speaker-attributed transcript with search; **Export transcript** in the rail downloads it.
- **Outputs** — the actions, decisions and open questions from this meeting. **Extract outputs** in the rail asks Zoe to draft them from the notes and the transcript; you confirm or reject the drafts here, under **To review**. A decision reaches the Decision Log only when a person confirms it.
- **Screenshots** — images attached to the meeting.

The rail holds **Participants** (add or remove people; talk-time shows when the transcript has speakers), **Linked** (the project, with **Open project**; **Link to an occurrence** for a ceremony; **Link to features**), **Details**, and the actions **Extract outputs**, **Share with team** (copies the link), **Export transcript** and **Archive meeting**.

## How to turn a meeting into actions

Nothing is created without your review.

1. Assign the meeting to a project (from the card's **Assign to project** or the rail's **Linked** block).
2. Click **Extract outputs** in the rail. Zoe drafts the actions, decisions and open questions from the notes and the transcript.
3. Open the **Outputs** tab. Under **To review**, edit or delete each draft action, then confirm the ones you want. They are added to the project and show up on [Today](/today) or in the project's board like any other [action](/docs/do/actions).

To read the meeting again, click **Re-extract outputs**. It replaces the drafts that nobody reviewed. It does not change a confirmed or rejected item.

## How to log the decisions

1. Click **Extract outputs** in the rail.
2. Open the **Outputs** tab. Under **To review**, confirm the real decisions and reject the rest. An open question is a decision with status Open.
3. Confirmed decisions appear in [**Plan → Decisions**](/go/decisions) with the quote from the transcript they came from.

You can also log a decision by hand from the meeting page.

## How to archive or delete

**Archive meeting** in the rail moves a meeting to the **Archive** tab, where it can be restored. Deleting is permanent and available from the list.

## How it connects

- **Access** — who can see a meeting follows its project: [Members, roles & access](/docs/collaborate/members-and-access).

- **Fireflies** — the automatic way meetings arrive: [Fireflies](/docs/meet/fireflies).
- **Actions** and **Projects** — where confirmed actions go: [Actions](/docs/do/actions), [Projects](/docs/do/projects).
- **Decisions** — confirmed decisions live in the Decision Log: [Decisions](/docs/plan/decisions).
- **Ceremonies** — a recurring meeting's occurrence can be linked from the rail: [Ceremonies & occurrences](/docs/meet/ceremonies).
- **Zoe** — the summary, drafted actions, features and decisions are all hers to draft and yours to confirm: [Zoe](/docs/zoe/assistant).
- **Knowledge** — transcripts are searchable from the [Knowledge base](/docs/zoe/knowledge-base).

## FAQ

**The summary is empty or wrong.**
Click **Regenerate** on the Summary tab, or **Edit** to write your own.

**Extract outputs found nothing.**
The transcript has no actions, decisions or open questions, or it is too short. Add notes with the follow-ups and click **Re-extract outputs**.

**Who can see a meeting?**
Members of its workspace; a meeting in a restricted project follows that project's access list. **Share with team** copies the link for people who already have access.

**Can I schedule a meeting from here?**
**Schedule meeting** books a future meeting with workspace members and sends calendar invites; it does not create a recorded meeting. See [Calendar & scheduling](/docs/meet/calendar).
