---
title: Decisions
description: "What a Decision is, the routes that create one, who confirms a draft, how the lifecycle works, and how Decisions reach a meeting agenda"
section: plan
order: 4
icon: IconFlag
updated: 2026-12-18
---

A Decision is a recorded choice. The Decision Log keeps every Decision of your workspace beside the architecture decision records (ADRs) of your repositories. A person confirms each Decision before it reaches the log. An agent can propose a Decision, but an agent cannot confirm one.

![The Decision Log](/doc-assets/decisions.png)

## What a Decision is

A Decision has these parts:

- A **title**: the outcome in six words or fewer, for example "Pricing stays per seat".
- A **statement**: one line that says what was decided, or the question to answer.
- A **body**: the context, the alternatives and the consequences.
- The **deciders**, an optional **owner**, and the **decided** date.
- A **source**: a meeting, a person or an agent.
- A **status** and a **review state**. See [How the lifecycle works](#how-the-lifecycle-works).

An open question is a Decision with the status **Open**. It is not a different record.

A good Decision passes three tests:

1. It is a choice between alternatives.
2. It constrains later work.
3. One named person can answer it.

## What a Decision is not

- **A task.** Work that someone must do is an [action](/docs/do/actions) or a ticket.
- **A status update or a fact.** Nobody chooses a fact.
- **A topic.** "Pricing" is a topic. "Pricing stays per seat" is a Decision.
- **An ADR.** An ADR is a file in git. The log shows it read-only, and a Decision can link to it.
- **A group of questions.** One question is one Decision. Split a Decision that asks two questions.

## Where to find it

[**Plan → Decisions**](/go/decisions) in the sidebar. Each product has a **Decisions** tab for its own Decisions. Each meeting's **Outputs** tab shows the Decisions and open questions from that meeting. You configure ADR sync at [workspace settings → **Decisions**](/go/settings/decisions).

## How a Decision is created

All routes use the same two server functions. One function logs a Decision directly. The other function writes the drafts of a meeting extraction. No other part of the app creates a Decision.

Two rules decide how a new Decision starts:

- If a person creates it with their own credential, it starts **confirmed**.
- If an agent creates it, or the caller labels it with the source `AGENT`, it starts as a **draft**.

The credential says who the caller is. A label can make a person's Decision a draft. A label cannot make an agent's Decision confirmed.

| Route | Who starts it | Starts as | Who confirms |
|---|---|---|---|
| **New decision** form in the app | A person | Confirmed. The form's default status is **Accepted**. | Nobody. The person who logs it confirms it. |
| CLI, SDK or MCP server, with a person's API token | A person | Confirmed. The default status is **Proposed**. | Nobody. The person who logs it confirms it. |
| CLI, SDK or MCP server, with an agent's key | An agent | Draft, with the source Agent | A person who can edit it, usually the owner of the agent |
| Any route, with `source: AGENT` | A person or an agent | Draft, with the source Agent | A person who can edit it |
| Zoe in chat or voice, and Zoe through WhatsApp, Telegram or Matrix | Zoe, for a person | Draft, with the source Agent | The person Zoe acted for |
| **Extract outputs** on a meeting | A person who clicks the button, or a ceremony with **Extract outputs automatically** | Draft, with the source Meeting. A question starts **Open**. Other drafts start **Accepted**. | A person who can edit the meeting |

These things do not create a Decision:

- **ADR sync.** It shows the `docs/adr` files of a repository as read-only ADRs.
- **A ceremony or its agenda.** An agenda lists Decisions that are already in the log.

### How to log a Decision in the app

1. Click **New decision**.
2. Write the **Title**: the outcome in six words or fewer. State the outcome, not the topic.
3. Write the **Decision** in one line: what changes for the product or its users.
4. Select the status: **Accepted**, **Proposed**, or **Open question** for a choice that nobody has made.
5. Set the **Decided** date.
6. Optional: name the **Required approvers**. A Decision with required approvers starts as **Proposed**.
7. Fill in the body under the headings **Context**, **Alternatives considered** and **Consequences**.
8. Click **Log decision**.

### How to extract Decisions from a meeting

1. Open the meeting.
2. Click **Extract outputs** in the right rail. Zoe drafts the actions, the Decisions and the open questions of the meeting.
3. Open the **Outputs** tab. The drafts are under **To review**.
4. Confirm each draft that is a real Decision. Reject the others.

The extraction has three protections:

- If the meeting has a transcript, each draft needs a transcript quote that supports it. The extraction discards a candidate with no quote.
- The extraction removes a candidate that repeats a Decision or an open question that the log already has.
- The extraction never confirms a draft.

A ceremony can do step 2 automatically. Turn on **Extract outputs automatically** in the ceremony's settings. A person must still review the drafts.

### Where to find the drafts

- A draft from a meeting is on that meeting's **Outputs** tab. [Inbox](/inbox) → **Waiting on me** → **Draft decisions to review** also shows one row for each meeting that has drafts.
- A draft from an agent is in the same Inbox section, one row for each draft.

A draft has a number, but it is not in the Decision Log, the counts or an agenda. Only the people who can confirm it can see it.

## How the lifecycle works

A Decision has two fields that change with time.

The **review state** says if a person stands behind the record:

| Review state | Meaning |
|---|---|
| **Draft** | An agent or a meeting extraction proposed it. It is not in the log. |
| **Confirmed** | A person confirmed it. It is in the log. |
| **Rejected** | A person rejected the draft. It stays out of the log. |

The **status** says where the choice is:

| Status | Meaning |
|---|---|
| **Open** | A question. Nobody has given an answer. |
| **Proposed** | A specific answer that is not accepted yet. |
| **Accepted** | The choice is made. |
| **Superseded** | A newer Decision replaced it. The older Decision shows **Superseded by**. |
| **Deprecated** | The choice does not apply now, and no Decision replaced it. |

The usual order is **Open** → **Proposed** → **Accepted** → **Superseded** or **Deprecated**. Use **Change status** on the Decision's page.

These rules apply:

- A new Decision cannot start as **Superseded** or **Deprecated**.
- Only a person can confirm a draft. An agent cannot.
- You cannot reject or delete a confirmed Decision. Supersede it or deprecate it, so that the log keeps its history.
- An agent cannot change the status, the statement, the body or the decided date of a confirmed Decision. The agent proposes the change as a new draft.

### Required approvers

A Decision can name **required approvers**: workspace members or Positions who must agree first.

- The Decision cannot become **Accepted** while an approver has not approved.
- The last approval moves a **Proposed** Decision to **Accepted**.
- Only a person can approve or decline. To decline, the approver must write a comment. The Decision stays **Proposed**.
- A change to the statement clears every approval.

## How Decisions reach a meeting agenda

A [ceremony](/docs/meet/ceremonies) has an agenda template. Two section kinds of the template read the Decision Log. A meeting does not create these items. The agenda only lists Decisions that are already confirmed.

| Section kind | What it lists |
|---|---|
| **Decisions pending** | Confirmed Decisions with the status **Open** or **Proposed**, oldest first |
| **Decisions made** | Confirmed Decisions that became **Accepted** after the previous occurrence started |

The ceremony sets the scope:

- If the ceremony reviews projects, **Decisions pending** lists the Decisions of those projects and the Decisions with no project. **Decisions made** lists the Decisions of those projects only.
- If the ceremony has a product and no projects, both sections list the Decisions of that product and the Decisions with no product.
- If the ceremony has neither, both sections list the Decisions of the whole workspace.

An agenda shows only the Decisions that every workspace member can read. A Decision in a restricted project or from a private meeting stays off the agenda.

Each pending item shows its number, its status, its owner, and how many times it was carried from an earlier agenda. A section shows 50 Decisions at most.

You can also add one Decision to an agenda section by hand. Find it by its D-number or its statement. This links a Decision that is in the log. It does not create one.

A confirmed **Open** or **Proposed** Decision stays on each agenda in scope until someone decides it. Thus, confirm only the Decisions that the meeting must answer, and write each one so that the meeting can answer it.

## How to write a Decision that is ready for a meeting

A Decision is ready for a meeting when it has these five things:

1. **A decider.** Name the one person who can answer. Put that person in **Owner** or in **Required approvers**.
2. **A statement that is a yes/no question.** "Do we keep the v1 endpoint for one more release?" is ready. "What about the API?" is not.
3. **A recommendation.** Write the answer you propose and the reason for it in the body.
4. **What it blocks.** Link the ticket, feature or scope that waits for the answer.
5. **A date.** Write the date when the answer is necessary.

Before the meeting, examine each pending Decision:

- If one person can answer it without the meeting, ask that person. Do not put it on the agenda.
- If it contains two questions, split it into two Decisions.
- If it is a task or a status update, reject the draft, or deprecate the confirmed Decision. Then create an action.
- If the answer exists, change the status to **Accepted** and record who decided.

## How to read the log

- Filter by status: **All**, **Accepted**, **Superseded**, **Proposed**, **Open**.
- Filter by source: **Code** (ADRs from git, read-only), **Meeting** (from a meeting), **Manual** (all other Decisions). The log has no filter for the source Agent: a confirmed Decision that an agent logged is under **Manual**. Its page shows which agent logged it.
- Filter by **Pillar** or **label**. ADRs have neither, so the log hides them while one of these filters is on.
- **Grouped** puts Decisions under their repository, ceremony or project. **Flat** is one list. **All products** narrows the log to one product.
- Each row shows the title, with the statement below it.
- Search matches titles, statements and bodies.

Decisions take their number from a workspace sequence (`D-0042`). ADRs keep the prefix of their repository (`API-0003`). When two ADRs have the same number, the group shows a **conflict** badge.

## The Decision's page

![A decision's page, with its evidence and links](/doc-assets/decision.png)

The page shows the title, the statement, the **Deciders**, the **Owner**, the ceremony or meeting, the **Evidence** quotes and the body. It has five controls:

- **Change status** moves the Decision through the lifecycle.
- **Edit scope** attaches it to a **Product**, **Project**, **Objective** or **Key result**.
- **Add Pillars or labels** files it under one or more Pillars, and labels it.
- **Link ticket, feature or scope** records what implements it. If you link a scope, the feature's page shows the Decision with the version of that scope.
- **Draft ADR** turns it into an ADR for a repository.

## How a Pillar groups its Decisions

A [Pillar](/docs/plan/pillars) is a standing area of work with its own page. The page groups the Pillar's Decisions by their links: one group for each scope, feature or ticket. Each group header shows the count and the newest decided date.

- **General** holds the Decisions with no link. It is always first and starts open.
- The other groups start collapsed, newest first.
- A Decision with several links appears in one group only: its scope, else its feature, else its ticket.

To move a Decision into a group, link it to that scope, feature or ticket from the Decision's page.

## How to see the graph

**Open graph** draws Decisions and ADRs in two views. The **Timeline** has one lane for each repository, ceremony or project, with **Today** marked. The relationship view shows the links **supersedes**, **mentions (detected)** and **formalised as ADR**. Click a Decision to open it.

## How to sync ADRs from git

1. Track the repositories under [workspace settings → Integrations](/go/settings?section=integrations) → **GitHub**. An administrator must install the GitHub App first. See [GitHub, Google & Monday.com](/docs/integrations/github-google-monday).
2. Open [workspace settings → **Decisions**](/go/settings/decisions).
3. Enrol the repositories whose `docs/adr` files you want in the log.

ADR sync does not create Decisions. The log shows each ADR read-only, and git stays the source of truth. Every workspace member can read a synced ADR, also the members with no access to the repository on GitHub.

## How it connects

- **Meetings**: **Extract outputs** drafts Decisions from a meeting. See [Meetings](/docs/meet/meetings).
- **Ceremonies**: an agenda lists pending and accepted Decisions. See [Ceremonies](/docs/meet/ceremonies).
- **Products**: tickets and features implement Decisions. See [Products](/docs/build/products).
- **Goals**: you can attach a Decision to an objective or a key result. See [OKRs](/docs/plan/okrs).
- **CLI**: `exponential decisions` lists, logs, links and moves Decisions. `decisions draft extract` drafts them from a meeting.

## FAQ

**Can I edit an ADR here?**
No. An ADR is a read-only copy of a file in git. Change the file in the repository.

**Who can log Decisions?**
Workspace members who can edit. An agent can also log a Decision, but it starts as a draft.

**My agent logged a Decision. Why is it not in the log?**
It is a draft. Open [Inbox](/inbox) → **Waiting on me** → **Draft decisions to review**, then confirm it or reject it.

**What is the difference between an open question and a proposed Decision?**
An open question has no answer. A proposed Decision is a specific answer that is not accepted yet.

**Why is the same Decision on the agenda each week?**
Its status is still **Open** or **Proposed**. Decide it, or deprecate it if the question does not apply now.
