# Feedback boards report votes and withdraw insights through the insight ref

## Status

Accepted on 2026-12-01. Extends the insight status reference from PR #1224 (see "Insight status reference" in CONTEXT.md).

## Context

An in-app feedback board (first: the open-source `feedback-board` library used by nuro) files each card as an insight through a public form with `exposeStatus`, and reads the triage state back with the signed `insightRef`. Three things were missing for the board to be useful and lawful:

- Its votes never reached Exponential, so the team could not see what users want most.
- The team cannot rewrite a card before publishing it, because the board never saw the published text.
- When a user deletes a card or their account, their text stayed in Exponential, in the insight and in a second copy in `FormSubmission.data`.

## Decision

1. **The ref is the only credential, for reads and writes.** A new public route `POST /api/forms/[slug]/insights/update` takes `{ votes?: [{ ref, count }], withdraw?: [ref] }` (at most 50 items) behind the same gate as the status read: IP rate limit, active form with `exposeStatus`, ref verified for this slug, insight created by this form in its workspace. The form is the source: there is no source field, so one board cannot write to another form's insights.
2. **Votes are one integer column, `Insight.votes`**, an absolute count (last write wins). Writing it does not bump `updatedAt`. A canonical insight shows its own votes plus its duplicates', summed when read. No voter identities and no weighting: the board keeps both.
3. **Published text is readable through the ref**: the status read adds `selfPublished`, and `title` and `body` only when the insight itself is published, because a person released that text for the board.
4. **Withdraw deletes the insight only while it is unpublished.** A published insight holds text a person reviewed and stays.
5. **An opted-in form keeps no copy of the submitted text.** `FormSubmission.data` is stored empty once the insight exists; a withdrawal also empties the copies of older submissions.
6. **The card kind** goes into the existing `Insight.category` through `fieldMap.category` on the `create_insight` destination.

## Considered options

- **An `InsightWeight` table per insight and source:** every board card files its own insight through its own form, so an insight has one source at most; per-source figures are each duplicate's own count.
- **A `canonicalRef` on the status read for duplicates:** it would let a board read an insight its form did not create. The board shows a duplicate as merged, with the canonical's state, which the status read already gives.
- **An API key per board:** a second credential to issue, store and rotate, for a capability the ref already proves.

## Consequences

- Rotating `AUTH_SECRET` invalidates outstanding refs for reads and writes alike.
- The form editor gains a Category mapping, and the "Let the submitter follow the insight's status" switch describes the new reach.
- The insights list shows a votes badge. Sorting by votes is left for later.
