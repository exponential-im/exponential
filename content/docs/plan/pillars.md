---
title: Pillars
description: "A Pillar is a standing area of work that never finishes. Learn what is a Pillar and what is not, what its page shows, and how to manage one"
section: plan
order: 5
icon: IconBuildingBank
updated: 2026-12-17
---

A Pillar is a standing area of a workspace's work. It never finishes. It has a standard to keep, not an outcome to reach.

Examples: DevOps, Go-to-market, Engineering management. In a personal workspace: Health, Learning, Reading.

Each Pillar has a page. The page shows all the work that is filed under the Pillar.

## Is it a Pillar?

Use these three tests.

1. **Can you mark it Done?** Then it is a Project or an Epic. It is not a Pillar.
2. **Is it one part of a product?** Then it is a Feature. Tag the Feature with the Pillar that it serves.
3. **Is it a Pillar?** A Pillar passes all of these:
   - It answers a standing question across many features. Example: "Is production healthy?"
   - It has a number or a standard that says what good looks like.
   - It has one accountable person.

Keep the list short. Three to six Pillars for each workspace is a good number.

## How a Pillar compares

| Concept | What it is | Does it finish? | How it relates to a Pillar |
| --- | --- | --- | --- |
| **Pillar** | A standing area of work in a workspace | No | |
| **Project** | A container for work with a status and an end | Yes | Can carry several Pillars |
| **Epic** | A group of tickets and actions in a product | Yes | Can carry several Pillars |
| **Feature** | One part of one product | No | Can carry several Pillars. A Pillar goes across features and products. |
| **Goal** | An outcome to reach in a period | Yes | Can carry several Pillars |
| **Label** | A tag with no page, such as a type or a repository name | No | A Pillar is a label with a page |
| **Feature Area** | A group of Features in one product. A Feature is in exactly one. | No | No relation. An item can carry several Pillars. |

A Pillar is a label that an admin promoted. The promotion gives it a page, a DRI and Positions.

## The hierarchy

Pillars are flat. A Pillar has no parent and no child.

The hierarchy has three levels:

1. The Pillar.
2. The Features, Epics and Projects that carry the Pillar.
3. The tickets and actions in them.

A Pillar does not depend on a product. A Project can have a product, Pillars, both, or neither.

## Where to find it

- The **Pillars** row in the sidebar opens the list of Pillars. The row shows only when the workspace has an active Pillar.
- Click a Pillar in the list to open its page.
- The page address is `/w/<workspace>/pillars/<pillar-name>`.
- Admins manage Pillars at [workspace settings → **Pillars**](/go/settings?section=pillars).

On the list, **Show inactive** adds the inactive Pillars.

![The Pillars list: one card for each active Pillar, with its description and a No DRI flag where the Pillar has no DRI](/doc-assets/pillars.png)

## What the page shows

![A Pillar page: the description, the DRI, the accountable Positions, then the goals and projects filed under the Pillar](/doc-assets/pillar.png)

The page shows these parts, from top to bottom:

| Part | What it shows |
| --- | --- |
| Name and description | The description says what good looks like for the area. |
| **DRI** | The one accountable person. |
| **Accountable** | The Positions for the Pillar, and the people who hold them. |
| **Goals** | The goals that carry the Pillar, with their key results. |
| **Active projects** | The projects that carry the Pillar. Each shows up to ten open actions. |
| **Epics** | The epics that carry the Pillar. Each shows up to ten open tickets and ten open actions. |
| **Loose work** | Tickets and actions that carry the Pillar and are not in a project or epic. A ticket whose feature carries the Pillar counts too. Unassigned items come first. |
| **Filed here from other work** | Tickets and actions that carry the Pillar themselves or through their feature, but their project or epic is not listed on the page. |
| **Recurring duties** | Recurring tasks that carry the Pillar. |
| **Decisions** | The standing decisions that carry the Pillar. See [how a Pillar groups its decisions](/docs/plan/decisions#how-a-pillar-groups-its-decisions). |
| **Resources** | Reading and reference items that carry the Pillar. |

The page hides finished items. Turn on **Show completed** to see them.

You see only the items that you can already see in other pages of the workspace.

## DRI and Positions

A Pillar has one **DRI**: the one person who is accountable for the area.

- The DRI must be a person who is a member of the workspace. An agent cannot be the DRI.
- A Pillar with no DRI shows a **No DRI** flag on its page and in the list.
- If the DRI leaves the workspace, the Pillar has no DRI again.

A Pillar can also list **Positions**. Positions tell people who to ask.

- A Pillar can list any number of Positions.
- Positions are for display only. The app does not send work to them.
- A Pillar with no Position shows a **No one accountable** flag on its page.
- A Position that nobody holds shows **Vacant**.

## How to manage Pillars

Only workspace owners and admins can do these tasks. Open [workspace settings → **Pillars**](/go/settings?section=pillars).

### How to create a Pillar

1. Go to **Add a Pillar**.
2. Type a name in **Or create a new one**.
3. Select a colour.
4. Write what good looks like for the area. This step is optional.
5. Click **Create Pillar**.

If a label with the same name exists, the app does not create the Pillar. Promote the label.

### How to promote a label

1. Go to **Add a Pillar**.
2. Select the label in **Promote a tag**.
3. Click **Promote**.

Each item that carries the label now carries the Pillar. No item changes.

### How to set the DRI and the Positions

1. Find the Pillar in the list.
2. Select a person in **DRI**.
3. Select one or more Positions in **Accountable Positions**.

### How to make a Pillar inactive

1. Find the Pillar in the list.
2. Click **Make inactive**.

An inactive Pillar does not show in pickers or in the sidebar. Each item keeps the Pillar, and its page still opens. To get it back, click **Make active** below **Inactive Pillars**.

### How to demote a Pillar

1. Find the Pillar in the list.
2. Click **Turn into label**.
3. Click **Turn into a label** to confirm.

The page goes away. Each item keeps the tag as a label. If you promote the label again, the page comes back with the same items. The DRI and the Positions also come back.

## How to file work under a Pillar

These items can carry a Pillar:

| Item | Where you add the Pillar |
| --- | --- |
| Project, Goal, Resource | The **Pillars** control on the item's page |
| Ticket, Epic, Feature, Action | The labels picker. Pillars are a separate group at the top. |
| Decision | **Add Pillars or labels** on the decision's page |
| Recurring task | The API only. The app has no picker for this yet. |

Rules:

- An item can carry several Pillars, or none. All its Pillars are equal.
- The work in a Project or Epic belongs to the Pillars of that Project or Epic. You do not tag each item. An item can also carry Pillars of its own.
- A ticket also belongs to the Pillars of its Feature. It takes only the Feature's Pillars, not its other labels.
- The Pillar page does not list Features yet. A ticket that is under a Pillar only through its Feature shows in the loose work.
- A decision belongs to a Pillar only when the decision carries the Pillar.
- If you add or remove a Pillar on a Project or Epic, the items in it do not change.

When you add an action or save a link, the form asks for the Pillars first. Then it offers the projects under those Pillars. If you select a project, the form also selects the Pillars of that project.

On the tickets board, set **Group by** to **Pillar**. A ticket shows below each of its Pillars and the Pillars of its epic and its feature. Tickets with no Pillar show below **No pillar**.

## Label rules

A label rule adds a label or a Pillar to a ticket automatically. Owners and admins manage rules at [workspace settings → **Label rules**](/go/settings?section=labelRules).

A rule has a condition and a label. These are the conditions:

- **PR is in repo**: the ticket's pull request is in this GitHub repository.
- **Epic is**: the ticket is in this epic.
- **Type is**: the ticket has this type.
- **Product is**: the ticket is in this product.

Example: **Product is** Platform → add the Pillar DevOps.

- Rules run when a ticket is created. It does not matter who or what creates the ticket.
- Rules run again when the pull request, epic, type or product of the ticket changes.
- Rules only add labels. They never remove a label.
- If you delete a rule, the labels that it added stay.

## The no-Pillar warning

If the workspace has an active Pillar and you save a ticket with no Pillar, the app shows a warning. The warning lists the Pillars that you can add.

- The warning does not stop the save.
- The ticket's page shows **No Pillar. Add one in Labels.** until you add a Pillar.
- A workspace with no Pillars shows no warning.

## How to rename a Pillar

1. Open the Pillar's page.
2. Click the name.
3. Type the new name.

Members who can edit workspace content can rename a Pillar and edit its description.

A new name changes the page address. Links that use the old name in the address stop working. Links that use the Pillar's ID continue to work.

## A project that looks like a Pillar

A project that is active for more than 90 days with no end date shows a hint: it is possibly a Pillar. The app does not convert it. To convert it, create the Pillar and file the work under it by hand.

## FAQ

**Can a Pillar have a sub-Pillar?**
No. Pillars are flat.

**Do two workspaces share a Pillar with the same name?**
No. Each workspace has its own Pillars.

**Is a Pillar the same as a Wheel of Life area?**
No. The [Wheel of Life](/docs/plan/wheel-of-life) uses a fixed set of life areas. A workspace makes its own Pillars.

**What happens to the work when a Pillar becomes inactive or a label?**
Nothing. Each item keeps the tag.
