---
title: Projects
description: Group related actions into a project with an owner, a status, a priority and the goals it serves
icon: IconFolders
order: 3
updated: 2026-12-10
---

A Project groups the actions that deliver one outcome. It has a status, a priority, a DRI, optional dates, and links to the [Goals](/docs/plan/goals) it serves. Each project has its own board, timeline, meetings and integrations, and its access can be opened to the workspace or restricted to named members.

![The Projects list filtered to Active and On Hold, with health, status, priority, DRI and ETA columns](/doc-assets/projects.png)

## Where to find it

**Work** → **Projects** in the sidebar. The page has three tabs — **Projects**, **Projects & Tasks** and **Timeline** — plus **Search** (⌘F), **Filter**, **Sort**, **Ask Zoe** and **New project**.

## How to create a project

1. Click **New project**.
2. Enter a **Project name** and, optionally, a **Project description** and **Instructions** — guidance Zoe and agents follow when they work inside the project.
3. Set the **Status** (**Active**, **On Hold**, **Completed**, **Cancelled**) and **Priority** (**None**, **Low**, **Medium**, **High**), and a **Start date** and **End date** if you have them.
4. Link it: **Link to Goals (Objectives)**, **Link to Key Results**, **Life Domains (optional)** and **Ceremonies (optional)**. With the Product Management plugin you can also pick a **Product**.
5. Choose a **DRI**, and decide access with the **Public project** and **Restricted project** switches (see below).
6. Save. The project appears in the list; if you cannot see it, check the status chips above the table.

## How to find a project

- Click a status or priority chip on **Filter** to narrow the list; the active chips show above the table.
- Change a project's **Status** or **Priority** inline from the dropdowns in its row.
- Switch to **Projects & Tasks** to see each project with its open actions, or **Timeline** to see projects by date.

## How to work inside a project

Click a project to open it. Its tabs:

- **Overview** — dates, linked goals and the **Status** card: the latest posted update on where the project stands (with its author, date and health), the actions completed today, the open actions in due-date order (overdue first), and the full activity log behind **Show all activity**.
- **Tasks** — the project's kanban board: **Backlog**, **To Do**, **In Progress**, **In Review**, **Done**, **Cancelled**. Drag cards to change status.
- **Goals** — the goals this project serves.
- **Timeline** — the project's actions and milestones over time.
- **Workflows** — automations linked to the project (see [Workflows](/workflows) in the user menu).
- **Meetings** — meetings linked to the project, including [Fireflies](/docs/meet/fireflies) recordings and the actions extracted from them.
- **Integrations** — task sync with **Notion Tasks Sync** or **Monday.com Integration** (one at a time), **Slack Notifications** with a **Slack Workspace** and **Slack Channel**, and a **Matrix Room** for summaries.
- **Access** — the project's members and who created it.

Projects owned by a team also get **Weekly Team Review** and **Weekly Commitments** tabs.

## How to post a project update

A project update is one or two sentences on where the project stands and what it waits on.

1. Open the project's **Overview** tab.
2. In the **Status** card, click **Post an update**.
3. Pick **On track**, **At risk** or **Off track**, write the update, and click **Post update**.

The card shows the latest update first, with **Earlier updates** behind it. You need edit access to the project to post. An update older than 7 days is marked **May be out of date**.

Agents and scripts can post an update too. From the [CLI](/docs/developers/cli):

```bash
exponential projects updates add --project <cuid|slug> --health at-risk -m "Waiting on the partner's written yes."
```

From an MCP client, use the `projects` tool with the operation `add_update` (see [MCP server and SDK](/docs/developers/mcp-and-sdk)). You need CLI 1.43.0 or later, or MCP server 0.24.0 or later.

## How to file a project under Pillars

1. Open the project.
2. In the header, find **Pillars**. Click **Add Pillar** or **Edit**.
3. Select one or more Pillars.

The actions in the project then count under those Pillars. The **Pillars** row shows only when the workspace has Pillars. See [Pillars](/docs/plan/pillars).

## How to control who sees a project

- Every member of the workspace can see an ordinary project, whatever their role.
- Turn on **Restricted project** to limit it to the creator, people added as members on the **Access** tab, and workspace owners and admins. Members of the owning team are not included automatically — add them as project members. People who attended a meeting can still view that meeting.
- To hand a project to a team, open the team under [Teams](/teams) in the user menu and add the project there.

## How it connects

- **Timeline** — projects by start and end date: [Activity, views, timeline & favourites](/docs/do/activity-views-timeline).

- **Access** — public and restricted projects and project guests: [Members, roles & access](/docs/collaborate/members-and-access).

- **[Actions](/docs/do/actions)** — a project's actions live on its **Tasks** tab and in the workspace board.
- **[Goals](/docs/plan/goals)** and **[OKRs](/docs/plan/okrs)** — link a project to the goals and key results it moves.
- **[Teams](/docs/collaborate/teams)** — team-owned projects gain the weekly review tabs.
- **[Notion](/docs/integrations/notion)** and **[Slack](/docs/integrations/slack)** — set up from the **Integrations** tab.
- **[Fireflies](/docs/meet/fireflies)** — recordings matched to a project appear on its **Meetings** tab.

## Tips

- Give a project a **DRI** and an **End date** — the **ETA** column and the **Timeline** tab are empty without them.

## FAQ

**Can I sync a project with GitHub issues?**
Not from the project page. The **Integrations** tab offers Notion and Monday.com for task sync.

**Does a project track a progress percentage?**
Not as a field you set. The header's **Progress** is counted from the project's actions: completed over the total, leaving out cancelled ones. The **Health** ring in the list summarises the project's state.
