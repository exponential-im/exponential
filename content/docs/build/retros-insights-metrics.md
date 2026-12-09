---
title: Retrospectives, insights & metrics
description: "The rest of a product's tabs: retrospectives per cycle, the insights surface where research and problems land, and the delivery metrics page"
section: build
order: 2
icon: IconChartBar
updated: 2026-12-09
---

Beyond the backlog, a product keeps three kinds of memory. **Retrospectives** record what a cycle taught you. **Insights** are the evidence behind the roadmap: pain points, feedback, personas, journeys and competitive observations, captured directly or through research sessions and public forms. **Metrics** is a read-only dashboard of how the product is delivering, cycle by cycle. All three need the Product Management plugin; see [Products](/docs/build/products).

## Where to find it

- **Retro** and **Insights** are tabs on every product page ([**Work → Products**](/go/products), then the product).
- **Metrics** is its own sidebar item under **Work**, workspace-wide, once the plugin is on.
- Research sessions live under the product's Insights tab; the older Problems and Research entries feed into the same surface.

## How to run a retrospective

![Creating a retrospective](/doc-assets/retro-new.png)

1. On the product's **Retro** tab, click **New retrospective**.
2. Give it a **Title**, optionally a **Linked cycle**, when it was **Conducted at** and the period it **Covers from** and **to**, and the **Participants**.
3. Write **What went well**, **What went poorly** and the **Action items**, then **Create retrospective**.

Retrospectives are listed on the tab newest first; a retrospective ceremony's occurrence can also capture one from the recorded meeting.

## How to capture insights

![The insights surface](/doc-assets/product-insights.png)

1. On the **Insights** tab, click **New insight**.
2. Choose a type: pain point, opportunity, feedback, persona, journey, observation, competitive or problem. Add the source it came from.
3. Insights arrive in **Inbox**; triage each one: link it to the feature it argues for (it then shows on the feature as evidence), **Park** it with a reason, mark it a **Duplicate of** another insight, or **Dismiss** it. An insight can also be made **Visible on the public feedback board**.

Insights also arrive on their own: a public [form](/docs/crm/pipeline-forms-broadcasts) can create one on submission, and a research session's findings are filed here.

## How to record research

1. From the product's **Overview** quick actions, click **New research** (research sessions are listed with the insights).
2. Enter a **Title**, the **Type** of study, when it was **Conducted at**, the **Participants** and your **Notes**, then **Create research**.
3. File what you learned as insights hung off the session, so each pain point points back to the interview it came from.

## How to read the Metrics page

![The Metrics page](/doc-assets/metrics.png)

**Metrics** shows, for **All cycles** and per cycle:

| Metric | What it measures |
|---|---|
| **Velocity** | Tickets completed in the cycle, with story points delivered alongside |
| **Tickets tracked** | Tickets in the cycle and how many are not yet complete |
| **Completion** | Completed tickets as a share of the cycle's tickets |
| **PRs merged** and **turnaround** | Pull requests merged in the cycle window and the average time from opened to merged, from GitHub pull request events |

**Metrics by cycle** draws the trend once two cycles have tickets; **Cycle breakdown** repeats the numbers for one chosen cycle. Turnaround stays empty until a tracked repository sends pull request events; see [GitHub, Google & Monday.com](/docs/integrations/github-google-monday).

### Bug flow

**Bug flow** sits below Delivery flow. It counts tickets of type **Bug** in the workspace.

- **Open bugs** is the number of bugs open now. A bug is open until it is Done, Deployed or Archived. Under it is the change against 4 weeks ago. A fall is good news and a rise is a warning.
- **Opened and closed per week** covers the last 12 weeks, oldest first. Opened is the day the bug was created. Closed is the day it last moved to Done, Deployed or Archived. A bug that was reopened and closed again counts once, at its later close. The last week ends today and is marked with `*`, because it is not over yet.
- **Open bugs at the end of each week** shows the backlog over the same 12 weeks. The last point is now, so it matches the headline.
- **Bugs fixed within 7 days** shows, for each week, the share of the bugs opened that week that were Done or Deployed 7 days after they were created, with the sample size, for example "43 of 71". Every bug opened in the week counts, fixed or not. An archived bug is not fixed. The newest weeks are left out until all their bugs are 7 days old, and a week with fewer than 3 bugs shows only its count.

To look at one kind of bug, pick a label in the box at the top right of the section, for example a `prod-bug` label for bugs that reached users. Every number in the section then counts only the bugs with that label. The pick is kept in the page address, so a link you share opens on the same label. Pick **All bugs** to go back. A label does not record when it was put on a bug, so the section shows the date the label was created and shades the weeks before it. A low count in those weeks means the label was not in use yet, not that there were fewer bugs.

When more bugs are opened than closed for several weeks, the number of open bugs grows. The section follows the member filter and the machine-filed switch.

### Leave out machine-filed tickets

The page header has a switch, **Leave out machine-filed tickets**, next to the member filter. A machine-filed ticket is one that an integration created from an alert or an error report, for example a Sentry bug. These tickets are filed by a system user called Errol.

The switch is on by default. Every ticket number on the page then leaves those tickets out: the cycle cards, Delivery flow, Where the work goes, Trends and People. A line under the header says how many machine-filed tickets were created or completed in the last 12 weeks. Turn the switch off to see the raw numbers. The switch is kept in the page address, so a link you share opens the same view, and it works together with the member filter.

Pull request numbers do not change with the switch, because they count pull requests, not tickets.

## How it connects

- **Products** — cycles, tickets and features, which everything here reports on: [Products](/docs/build/products).
- **Ceremonies** — a retrospective ceremony's occurrences carry retro actions onto the next agenda: [Ceremonies & occurrences](/docs/meet/ceremonies).
- **Forms** — a public form can file insights straight into a product: [Pipeline, forms & broadcasts](/docs/crm/pipeline-forms-broadcasts).
- **Sprint insights** — the agent-facing view of the same delivery signals: [Sprint insights](/docs/build/sprint-insights).
- **GitHub** — the source of the pull request metrics: [GitHub, Google & Monday.com](/docs/integrations/github-google-monday).

## FAQ

**Velocity shows tickets, not points.**
The headline is the completed-ticket count; points delivered are shown beside it and depend on tickets having story points.

**Why is there no trend line?**
It appears once a second cycle has tickets.

**Where did Problems go?**
Problems are an insight type now; the old Problems page feeds the Insights tab.
