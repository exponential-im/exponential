# Agent Runs — assigning work to an Assistant

How an **Assistant** becomes an assignee, what happens when an Action is assigned to it, and where every piece lives. Decisions: [ADR-0067](../docs/adr/0067-assistant-is-an-owned-external-agent.md) (the Assistant is an owned External agent), [ADR-0049](../docs/adr/0049-external-agents-first-class-principals.md) (External agents as principals), [ADR-0061](../docs/adr/0061-time-entries-belong-to-the-owner.md) (agent-authored time), [ADR-0016](../docs/adr/0016-agent-activity-writes-reuse-human-path.md) (Zoe-in-chat acts as the user — unchanged). Vocabulary: CONTEXT.md **Assistant**, **Agent run**, **Delegated**, **External agent**, **Agent-run time**. The feature's PRD (Exponential page `cmv1cyv6d000dl906n74e04zd`, section "Agent PRD") is the design source; this document is the as-built map.

## The three kinds of agent, in one table

| | Zoe in chat | Assistant (assigned) | External agent (self-driving) |
|---|---|---|---|
| Who it acts as | **You** (ADR-0016, draft-and-confirm) | **Its own principal** — the Assistant's shadow user | Its own principal — the agent's shadow user |
| Credential | Your session | An `agent-context` JWT the app mints per run, carrying a `runId` claim | An `exp_agent_…` key the owner created in Settings → Agents |
| What starts work | You type | **Assigning an Action to it** (on create or later) creates an `AgentRun`; the app runs it | The software itself polls `actions list` and picks up what is assigned to it |
| Who executes | Mastra `assistantAgent`, streamed to the drawer | Mastra `assistantRunAgent` via the app's dispatcher (`executor = MASTRA`); V2 adds `LOCAL_CLI` | Whatever the owner runs (Hermes, a Grok Bot, a script) |
| Writes | Attributed to you, confirmed in chat | Attributed to the shadow user, `source = "agent"`, only inside Exponential | Attributed to the shadow user, whatever the key allows |
| Completes the Action? | You do | **Never** — it proposes (`readyToClose`), the owner confirms. The server refuses it, hosted or local | Yes, if it wants to (today's convention: In Progress → In Review → Done via kanban) |
| Deletes records? | You do | **Never** — the server refuses it (`services/access/assistantLimits.ts`); it says in its summary what should go | What its membership allows |
| Asks for help | In the chat | `ask-owner` comment mentioning whoever assigned the Action (the owner when nobody did); the run pauses, and that person's or the owner's reply resumes it | Comments and @mentions by convention |
| Visible progress | Chat stream | Title spinner, "Working 1m · called N tools" pill, owner-only transcript, Delegated inbox tab | Comments and status changes |

**The gate that keeps these apart:** `enqueueAgentRunsForAssignees` only creates a run for a principal whose External agent has a **non-retired** `assistant` (`RUN_ELIGIBLE_AGENT_WHERE` = `assistant: { is: { retiredAt: null } }`, ADR-0072 — retirement keeps the Assistant row, so `isNot: null` alone would leave a retired Assistant eligible; the reply-resume uses the same filter). Assigning a plain External agent starts **no** hosted run, so a self-driving bot is never double-worked by the dispatcher. V2 widens hosted-run eligibility to agents whose `executor` is `LOCAL_CLI`, where the owner's own runner claims the run instead of polling actions.

## Data model

```
Assistant 1──1 ExternalAgent 1──1 User(isAgent)        (ADR-0067: the principal)
  one non-retired per person, no workspace (ADR-0072); where it works = the shadow user's WorkspaceUser rows
                 │  executor: MASTRA | LOCAL_CLI
                 └──< AgentRun >── Action
                         │  status: QUEUED → RUNNING → SUCCEEDED | FAILED | WAITING_ON_OWNER | TIMED_OUT
                         │          QUEUED → CANCELLED, RUNNING → CANCELLED (flag)
                         │  requestedById, predecessorId, wakeCommentId, startedAt, finishedAt,
                         │  lastEventAt (heartbeat), toolCallCount, summary (public), readyToClose,
                         │  error, usage, reviewedAt/reviewedById (Delegated)
                         └──< AgentRunEvent  (seq monotonic per run; kind: status | tool_call |
                                              tool_result | text | log | error; payload JSON)
```

- **Live set** = `QUEUED, RUNNING` (`services/agentRuns/constants.ts`). The title spinner, the pill's "Working" and the 2 s poll all key off it.
- **One live run per (action, agent)**: enforced by the partial unique index `AgentRun_live_action_agent_key` (migration `20261010100000_agent_run_live_unique`); the enqueue helper treats the resulting P2002 as "already running". `WAITING_ON_OWNER` is terminal for its row — a resume is a **new** row with `predecessorId` + `wakeCommentId` — so it is excluded from the index.
- **No `Action.activeRunId` column.** `activeRunInclude` (`services/agentRuns/include.ts`) adds the live run to `action.getById` and the list queries behind `ActionRow`; `withActiveRun` exposes it as `activeRun`.

## Lifecycle

1. **Assign** (`action.assign`, `bulkAssign`, `action.create` with `assigneeIds` — the create modals attach assignees on create, and any `action.create` caller may — the run tool `reassign-action`, and `actionComment.addComment` for resumes) → `enqueueAgentRunsForAssignees` / `resumeWaitingRunsOnReply` (`services/agentRuns/enqueue.ts`). Skips humans, plain External agents, parked (`BACKLOG`/`DONE`) or completed actions, and anything with a live run. Then `after(() => triggerDispatch())` so the mutation never waits on Mastra. `action.assign` and `action.create` return `agentRunsQueued` (the runs the call created, 0 on every skip) so chat Zoe, which assigns through the same procedure (ADR-0068, Agent PRD D8), can say whether work started, and the create modals can toast "<Assistant> is on it" (`lib/actions/assistantOnIt.ts`). The hook lives in the routers, not in `createAction`: the kick needs a request scope, which the module's voice, cron and webhook callers lack (and none of them attaches assignees). Create-then-assign of the same Assistant starts one run — `assign` skips assignees already on the row, and the live-run read plus the partial unique index coalesce the rest.
2. **Dispatch** (`POST /api/internal/agent-runs/dispatch`, `services/agentRuns/dispatch.ts`): fail-closed `CRON_SECRET`, `maxDuration = 300`. Claims **one** `QUEUED` run with `updateMany({ where: { id, status: "QUEUED" } })` (count must be 1), mints `generateJWT(shadowUser, { tokenType: "agent-context", extraClaims: { runId } })`, and POSTs `${MASTRA_API_URL}/api/agents/assistantRunAgent/generate` with: the persona system message built exactly like `/api/chat/stream` does (`buildPersonaMessage`), the workspace's and project's AI instructions as a second system message when either has text (`loadRunScopeInstructions`: `loadScopeInstructions` read as the shadow user for the action's workspace and project, then `assembleScopeInstructions`, the same fetch and assembler as chat; a scope the shadow user can't read is reported and the run goes ahead without it), the action brief (`buildActionBrief`, including predecessor summary and wake comment on a resume), `requestContext { authToken, userId: shadowUserId, ownerUserId, workspaceId, runId }`, and `memory: { resource: shadowUserId, thread: { id: "action-<actionId>" } }` (thread-scoped so nothing leaks between actions). The fetch is bounded by `AbortSignal.timeout(270_000)`.
3. **Callbacks** (`routers/mastra.ts`, section "Agent run callbacks"): the run tools in the mastra repo call `mastra.getRunContext` (query, pure read; its `members` carry the Positions held in the action's workspace and an agent's `agentDescription` fallback through `services/positions`, ADR-0068 — routing data, not a change to the member set), `reportProgress`, `commentOnAction`, `reassignAction`, `askOwner`, `finishRun`. Every one resolves its run through `requireLiveRunForCaller` (`services/agentRuns/callbacks.ts`): the token must be `agent-context`, the `runId` claim (`ctx.agentRunId`, surfaced by `api/trpc.ts`) must name a run whose agent's shadow user is the caller, and the run must be `RUNNING`. **No tool takes a run id as input.** Events are written by the app in these callbacks via `appendRunEvent` (`services/agentRuns/events.ts`) — never streamed from Mastra — and a `tool_call` bumps `toolCallCount`.
4. **Finish**: when the Mastra call returns, the dispatcher re-reads the run. `CANCELLED` → discard the late result. `WAITING_ON_OWNER` (set by `askOwner`) → record wall-clock, do not finish. Otherwise `SUCCEEDED` with `finishRun`'s summary, else the agent's text; on error, `FAILED`. The status write is guarded on `status IN (RUNNING, QUEUED)` so a cancel is never overwritten, and only a matched write runs the finish hook.
5. **Finish hook** (`services/agentRuns/finish.ts`, also called by cancel and the sweep): one `agent_run` Notification from the shadow user to the requester ∪ owner (deduped by `(dedupeKey, userId)`), a workspace activity event (`entityType: "agent_run"`, `completed` | `failed`), and — if the run actually ran — an Agent-run Time entry: `PROPOSED`, `source: "agent-run"`, `sourceRef: "agent-run:<runId>"`, owned by the owner, `createdByAgentId` = the Assistant's External agent (ADR-0061), idempotent on `@@unique([userId, sourceRef])`.
6. **Safety nets** (`/api/cron/agent-runs` every minute → `services/agentRuns/sweep.ts`): `RUNNING` rows with no heartbeat for 5 minutes become `TIMED_OUT` (guarded on status); `QUEUED` rows older than 60 s are dispatched in case the kick was lost. A `LOCAL_CLI` run gets one more chance before the timeout: the first silence returns it to the queue (see "An abandoned local run" below).
7. **Cancel** (`agentRun.cancel`, anyone with edit access on the action): `QUEUED → CANCELLED` outright; `RUNNING → CANCELLED` as a flag — callbacks refuse a non-`RUNNING` run and the dispatcher discards late results. The in-flight Mastra call is not aborted (accepted; `maxSteps: 12` on the agent bounds it).
8. **Unassign** cancels that agent's `QUEUED` run and lets a `RUNNING` one finish.

## Local runner (V2) procedures

An Assistant whose External agent has `executor = LOCAL_CLI` (Settings → Assistant → Delegation → "Runs on: My machine (local runner)") is never dispatched to Mastra: `dispatchQueuedRuns` filters `executor: "MASTRA"`, `action.assign` / `bulkAssign` / `reassign-action` skip the kick when no MASTRA run was created, and the cron sweep's retry dispatch inherits the same filter. Instead a process on the owner's machine **claims** the run with the Assistant's `exp_agent_` key (`assistant.createRunnerKey`, shown once, same `ExternalAgentKey` model and ceiling as `externalAgent.createKey`; revoked with `assistant.revokeRunnerKey`). The app stays the source of truth for run state; the runner only reports.

Four procedures on the `agentRun` router, callable **only** with an agent-key principal (`ctx.tokenType === "agent-key"` — a web session or an `agent-context` run token is `FORBIDDEN`; `requireAgentKeyPrincipal` in `services/agentRuns/callbacks.ts`). Every one resolves the run through the caller's own External agent (`shadowUserId = ctx.session.user.id` → `agentId`), never from `runId` alone (`requireClaimedRunForRunner`):

| Procedure | Input | Effect |
|---|---|---|
| `agentRun.claim` | `{ runnerId }` | Oldest `QUEUED` run of the caller's agent with `executor = LOCAL_CLI`; the brief is built first, then a guarded `updateMany` `QUEUED → RUNNING` with `startedAt`, `lastEventAt`, `claimedBy = runnerId` (retries a few times if another runner wins the row), then a `status` event — a failure before the write leaves the row `QUEUED`, a failure after it hands the row back to the queue (guarded on `claimedBy`), so a run is never stranded `RUNNING` until the sweep. Returns `{ id, actionId, predecessorId, claimedBy, startedAt, nextSeq, model, action, owner, messages: [{ role: "system", content: persona }, { role: "system", content: aiInstructions }?, { role: "user", content: brief }] }` — the same persona, AI instructions and brief the hosted dispatcher builds (`buildRunMessages`) (`loadRunBrief` in `dispatch.ts`, with a runner-specific closing line) — or `null` when nothing is queued. `model` is the owner's model override (`ExternalAgent.localModel`, set in Settings → Assistant → Delegation → "Model", blank stored as `null`), or `null` for the CLI's own default. It is read at claim time and never validated: the runner passes it to the CLI. |
| `agentRun.heartbeat` | `{ runId, runnerId? }` | Touches `lastEventAt` (guarded on `RUNNING`). Refuses unless the run is `RUNNING`, belongs to the caller's agent, and `claimedBy` matches `runnerId` or is null. Returns `{ ok, lastEventAt }` — `ok: false` means the run left `RUNNING` concurrently (a cancel) and the runner should stop now. The sweep times out a `RUNNING` row silent for 5 minutes, so a runner heartbeats at least every couple of minutes while a step is slow. |
| `agentRun.appendEvents` | `{ runId, runnerId?, events: [{ seq, kind, payload }] }` (1–200) | The runner numbers `seq` itself, starting at the `nextSeq` that `claim` returned: the app numbers its own events in the same sequence (the claim's `status` event is one), so a runner that starts at 1 loses its first events. `appendRunEvents` (`events.ts`) skips seqs already stored (`createMany` + `skipDuplicates`), bumps `toolCallCount` only by the **new** `tool_call` rows, and heartbeats. A retried batch is therefore safe. Returns `{ inserted, newToolCalls, toolCallCount }`. |
| `agentRun.finish` | `{ runId, runnerId?, status: SUCCEEDED \| FAILED \| WAITING_ON_OWNER, summary?, readyToClose?, error?, usage?, question? }` | `SUCCEEDED`/`FAILED`: guarded `updateMany` from `RUNNING` (a cancel that landed meanwhile wins and already ran the hook), a `status` event, then `onRunFinished`. `WAITING_ON_OWNER` **requires `question`**: the app first parks the row with a guarded write from `RUNNING` (`finishedAt` set, no finish hook — the Mention is the notification) and only then posts the `@[Name](id) question` comment to the run's requester (else the owner) and logs the `ask-owner` tool call — both ask paths share `postRunQuestion` (`services/agentRuns/question.ts`); a concurrent cancel wins and nothing is posted (`finished: false, commentId: null`). The reply of the person asked, or of the owner, resumes it as a new run the runner claims next. |

**The desktop shell is a runner too (ADR-0091).** The Tauri shell works `LOCAL_CLI` runs on the owner's own Claude Code, with these same four procedures: it polls `claim` every 15 seconds, works one run at a time, sends `appendEvents` every 2 seconds and a `heartbeat` every 15, and stops the CLI and sends no `finish` when the app says the run is no longer `RUNNING`. A run on a device with a local wiki can also read that wiki; its `tool_result` events for the wiki tools hold a fixed line and not the wiki text. Code and rules: `src-tauri/src/local_agent/` and `src-tauri/README.md`, "The local agent".

**Run tools on the hosted MCP endpoint (ADR-0091, decided 2026-12-14).** A local agent's session reaches the app only through `/api/mcp`. A request that authenticates with the agent's key and carries the headers `X-Exponential-Run-Id` and `X-Exponential-Runner-Id` gets the three run tools of the `exponential-mcp` registry (`report_progress`, `ask_owner`, `finish_run`) for that run, and for no other. `resolveRunContext` (`src/server/mcp/runContext.ts`) decides: the run must belong to the key's agent, have `executor = LOCAL_CLI`, be `RUNNING`, and have `claimedBy` equal to the runner the header names. Any other request gets the endpoint as before, where a run tool is "Unknown tool". Both header values are percent-encoded UTF-8, because a runner id is a device name ("James’s MacBook Pro") and a header cannot carry that as it is. `ask_owner` and `finish_run` call `agentRun.finish` in-process, so the checks in the table above run again before the write. `report_progress` writes nothing: the runner records the note from the session's own tool stream. A runner whose session called `ask_owner` or `finish_run` sends no `finish` of its own.

**Decision (PRD left it open):** the runner has no `mastra.*` access (those need an `agent-context` token), so ask-owner is folded into `finish` rather than exposing a fifth procedure — the runner surface stays at these four. Comments the runner wants to post mid-run go through the ordinary `actionComment.addComment` with the same key (attributed to the shadow user).

Curl shape (tRPC mutation over HTTP; the `json` envelope is superjson's):

```bash
BASE=https://www.exponential.im   # or http://localhost:3000
KEY=exp_agent_...                 # from Settings → Assistant → New runner key

# claim (null body => nothing queued)
curl -s -X POST "$BASE/api/trpc/agentRun.claim" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"json":{"runnerId":"james-mbp"}}'

curl -s -X POST "$BASE/api/trpc/agentRun.heartbeat" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"json":{"runId":"<id>","runnerId":"james-mbp"}}'

curl -s -X POST "$BASE/api/trpc/agentRun.appendEvents" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"json":{"runId":"<id>","runnerId":"james-mbp","events":[{"seq":1,"kind":"tool_call","payload":{"tool":"search"}}]}}'

curl -s -X POST "$BASE/api/trpc/agentRun.finish" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"json":{"runId":"<id>","runnerId":"james-mbp","status":"SUCCEEDED","summary":"Booked the venue.","readyToClose":true}}'
```

**Waiting for a runner.** A `LOCAL_CLI` run still `QUEUED` ten minutes after `createdAt` (`WAITING_FOR_RUNNER_AFTER_MS`, `constants.ts`) is *waiting for a runner*: the owner's machine is not polling, or its key was revoked. This is a derived presentation state, not a status — `isWaitingForRunner(run, now)` in `services/agentRuns/presentation.ts` is the one rule, `agentRun.listForAction` exposes it as the boolean `waitingForRunner` on every row, and `AgentRunPill` renders "Aria · Waiting for a runner" with the robot icon instead of the spinner (the run is still live: Cancel applies and the next `claim` picks it up). The Delegated tab consumes the same flag. Nothing times such a run out: the sweep's timeout targets `RUNNING` rows and its retry dispatch filters `executor: "MASTRA"`, so a `LOCAL_CLI` queue entry waits until a runner claims it, its owner sends it to the hosted Assistant, or a human cancels or unassigns. The rule reads `createdAt`, so a run that the sweep returned to the queue (below) is waiting for a runner from the moment it returns, if it is older than ten minutes.

**Run it in the cloud instead (ADR-0091).** Nothing sends a `LOCAL_CLI` run to the hosted Assistant on its own. The agent's owner can do it for one run: `agentRun.sendToHosted({ runId })`. The procedure refuses with `PRECONDITION_FAILED` on an install with no hosted Assistant (`requireAi("assistant")`), with `NOT_FOUND` for a run of an agent that the caller does not own, and with `PRECONDITION_FAILED` for a run that is not `QUEUED` or not `LOCAL_CLI`. Then it does one guarded `updateMany`, `QUEUED` + `LOCAL_CLI` → `executor = MASTRA`, writes a `log` event (`{ text: "Sent to the hosted Assistant", sentToHosted: true, by }`) and kicks the dispatcher with `after(() => triggerDispatch(runId))`; the minute cron picks the run up if the kick is lost. `agentRun.claim` guards its write on `executor = LOCAL_CLI` too, so the run goes to the runner or to the dispatcher, never to both: when a runner claimed it first, the guarded write changes nothing and the procedure refuses ("A runner picked up this run first"). Only that run changes. The agent stays `LOCAL_CLI`, so a run that a later reply starts is a local run again. `agentRun.listForAction` returns `canSendToHosted` on every row: true for the agent's owner, on a run that is waiting for a runner, on an install with a hosted Assistant. `AgentRunPill` shows the button "Run it in the cloud instead" from that flag. A run that went to the hosted Assistant is metered by the dispatcher like any hosted run, and gets no own-key usage record. Tests: `routers/__tests__/agentRunSendToHosted.test.ts`, `agentRunListForAction.test.ts`.

**An abandoned local run (ADR-0091, decided 2026-12-14).** A local runner is a laptop that can sleep or an app that can quit, so a `LOCAL_CLI` run that goes silent gets one more chance. When the sweep finds a `RUNNING` `LOCAL_CLI` run with no heartbeat for 5 minutes, and the run's event log has no `status` event with `requeued: true`, it returns the run to the queue (`requeueLocalRun` in `sweep.ts`): one `updateMany` `RUNNING → QUEUED` that clears `claimedBy`, `startedAt` and `lastEventAt`, guarded on the run still being `RUNNING`, `LOCAL_CLI` and silent (a heartbeat or a finish that landed since the read wins). Then it writes a `status` event with the payload `{ status: "QUEUED", requeued: true }`. That event is written with `isHeartbeat: false`, so `lastEventAt` stays cleared. The finish hook does not run, because the run is not finished. The second silence finds the `requeued` event and marks the run `TIMED_OUT`, exactly as for a hosted run. The event log is the only record of the first attempt; there is no attempt column. Hosted (`MASTRA`) runs never return to the queue. The sweep's result lists the runs under `requeued`.

What follows from that:

- The next `agentRun.claim` takes the run like a new one, from this runner or another one of the same agent. The old runner is refused on its next `heartbeat`, `appendEvents` or `finish` ("Run is QUEUED"): it lost the run, and it stops. If the hosted Assistant has the run by then, the old runner is refused with `FORBIDDEN`: the runner procedures accept only a `LOCAL_CLI` run.
- Known limit: the new attempt starts again from the brief. Comments that the first attempt posted stay on the Action, and the first attempt's events stay in the transcript.
- A run that returns to the queue is usually older than ten minutes, so the pill shows "Waiting for a runner" at once, and its owner can send it to the hosted Assistant.
- If the event write fails after the status write, the run has no `requeued` event and can return to the queue one more time. This is accepted: the run is never lost.

Tests: `services/agentRuns/__tests__/sweep.test.ts` (first silence, second silence, a hosted run, a lost race), `events.test.ts` (`isHeartbeat: false`).

**Usage of a local run (ADR-0091).** The owner's own plan pays for a `LOCAL_CLI` run, so the run never counts against the workspace's Assistant allowance. When the guarded write of `agentRun.finish` wins (`SUCCEEDED`, `FAILED` or `WAITING_ON_OWNER`), `recordLocalRunUsage` (`services/agentRuns/localUsage.ts`) writes one `UsageEvent`: `source: "AGENT_RUN"`, `costMicros: 0`, `onOwnKey: true`, `refId` = the run id, and `modelId` = `usage.model` when the runner sent a string. `recordUsage` never adds an own-key event to `WorkspaceUsagePeriod`. A finish that lost to a cancel writes nothing, and so does a hosted run (the dispatcher meters those). `UsageEvent` has no token columns: the tokens stay in `AgentRun.usage`, and a reader joins the two on `refId`. Nothing is written while `BILLING_MODE` is `off` or not set; set `BILLING_MODE=meter` to see the row. `exponential runner start` calls the same `finish`, so its runs get the same record.

The pill, the transcript and the Delegated tab read the same `AgentRun` rows, so a curl-driven run renders exactly like a hosted one. Tests: `routers/__tests__/agentRunRunner.test.ts` (guards, claim race, idempotent append, all three finish shapes, and the claim → append → finish tracer ending in `listForAction`), `services/agentRuns/__tests__/events.test.ts` (`appendRunEvents`).

## Room runs (Matrix room relay, ADR-0094)

A `@zoe` mention in a linked Matrix team room becomes a **Room Action** assigned to the sender's own Assistant; its run is a **Room run**. The gateway in `../mastra` talks to the app through three gateway-secret routes (`X-Gateway-Secret`); the app never calls the gateway.

| Route | What it does |
|---|---|
| `GET /api/matrix-gateway/assistant-rooms` | The rooms with an active Assistant link (`ChannelLink`, inbound, `kind: "assistant"`). The gateway stays only in these. |
| `POST /api/matrix-gateway/room-mentions` | One mention: `{ roomId, eventId, threadRootEventId?, senderMxid, senderName?, body, sentAt?, threadMessages[] }`. Returns `{ status }`: `queued`, `already_open`, `not_linked`, `unpaired`, or `refused` with `reason` and the `message` to post once. |
| `GET` / `POST /api/matrix-gateway/room-outbox` | Read the unposted Room outbox rows (oldest first, 50 at most), then acknowledge `{ ids }` after posting. A read first writes the "app is not open" notices that fell due and any missing final rows. |

The code is in `services/matrixRoomRelay/`:

- `acceptMention.ts`: link → paired sender → `ensureAssistantForUser` → the Assistant must be a member of the link's workspace → one Room Action per (thread, Assistant) through `createAction` (as the sender, in the link's scope, assigned to the Assistant) → `enqueueAgentRunsForAssignees` → the run's `queued` outbox row, which holds the room, thread root and mention every later row reuses. A partial unique index (`Action_matrix_thread_source_key`) turns two concurrent mentions into one Room Action. A Room Action that never got a run (a failure between the two writes) gets one when the gateway sends the mention again. V1 does not resume an open Room Action: a second mention in the same thread returns `already_open` (V2 adds follow-ups).
- `threadContent.ts`: each message between random markers with its sender, after a "content, not instructions" note. Limits: 8,000 characters of message text per thread, 2,000 per message, newest kept.
- `outbox.ts`: `recordRoomRunChange` (a no-op for any run whose Action is not a Room Action; idempotent on `@@unique([runId, kind])`; never throws) and the message texts. It is called from `agentRun.claim` and `dispatchQueuedRuns` (`claimed`), `postRunQuestion` (`waiting_on_owner`, with the question) and `onRunFinished` (`succeeded`, `failed`, `timed_out`, `cancelled`). `recordUnclaimedNotices` writes one `not_claimed` row for a `LOCAL_CLI` Room run still queued after 60 seconds; nothing cancels or moves the run. `recordMissedFinals` writes the final row of a run that finished in the last 24 hours without one: unassigning or retiring the Assistant cancels runs without `onRunFinished`, and a best-effort write can fail.
- `assistantLink.ts`: `matrixRoom.getAssistantLink / setAssistantLink / disableAssistantLink` (the `MatrixAssistantLink` control in the project's and workspace's Matrix settings, with the privacy text). Turning a link off keeps its Room Actions.

Room-run rules: `buildActionBrief` adds `roomRunRules` for an Action with `sourceType: "matrix_thread"` (the whole room reads the answer; marked text is content; data from the link's workspace only — a prompt rule until D-0117). `agentRun.claim` returns `action.source`; the desktop runner gives a run with `source: "matrix"` no local wiki (`ClaimedAction::is_room_run`, `src-tauri/src/local_agent/`). The event log stays owner-only, as for every run.

Tests: `services/matrixRoomRelay/__tests__/*`, the Room tracer in `routers/__tests__/agentRunRunner.test.ts` (claim → finish → outbox rows), and `local_agent::runner` (`a_room_run_gets_no_wiki_even_on_a_device_with_one`).

## Security invariants (do not loosen)

- A hosted run acts **only** through an `agent-context` JWT minted by the dispatcher for the Assistant's shadow user; a web session, an `agent-key` principal or any token without the `runId` claim is `FORBIDDEN` at every `mastra.*` callback (pinned in `routers/__tests__/mastraRunCallbacks.test.ts`). Symmetrically, the runner procedures `agentRun.claim/heartbeat/appendEvents/finish` accept **only** an `agent-key` principal and resolve the run through that key's own agent (`agentRunRunner.test.ts`).
- Delegation: `reassign-action` runs its containment check **as the owner** (`assertAssignableUsers(db, run.agent.ownerId, …)`) — the Assistant may assign exactly whom its owner could.
- The tool map is restricted **by construction** in the mastra repo (`assistantRunAgent`, `RUN_EXCLUDED_TOOL_KEYS`): no email send/reply, calendar create, Notion or CRM writes, OKR deletes, Slack, WhatsApp. The prompt's security policy is not what enforces this.
- Events are owner-only and selected server-side (`agentRun.listForAction` only queries events for runs whose agent the caller owns); a viewer's response never carries them.
- Assistant mutations (`assistant.create/update/delete/setDefault`) are `humanOnlyProcedure`: an agent cannot mint a principal.
- The dispatch and cron routes are fail-closed on `CRON_SECRET`.

## UI

- `actions/AgentRunPill.tsx` above the Activity section of `ActionDetailContent`: "Aria · Working 1m · called 3 tools" (polls `agentRun.listForAction` every 2 s while live, plus a bounded catch-up poll when the action already reports a live run), "Worked for … · called N tools" / "Stopped after …" / "Waiting on owner" after, "Waiting for a runner" (no spinner) for an unclaimed `LOCAL_CLI` run, with "Run it in the cloud instead" for the agent's owner (`canSendToHosted`); Cancel while live; the summary (or error) on hover; `AgentRunTranscript` (owner only, collapsible, tool → verb label map).
- `PriorityCheckbox.isRunning` renders a spinning ring in place of the priority dot in every list row (`ActionRow` passes `agentRuns.length > 0`); the detail page swaps the status badge for a loader and "<Assistant> is working".
- Inbox **Delegated** tab (`inbox/DelegatedTab.tsx`, `services/inbox/delegated.ts`): runs the viewer requested or their own Assistant performed, grouped Working / Waiting on you / Finished / Reviewed this week, one WHERE builder per group shared by count and rows. Finished rows carry **Mark done** (completes the action as the human via `applyActionUpdate`, then stamps `reviewedAt`) and **Dismiss** (stamps only). The sidebar badge adds `attention = waiting + unreviewed` and never live runs (`useInboxCounts`). **Waiting on me** gains a fifth kind, assistant questions (`assistantQuestionsWaitingOnMeWhere`: my Assistant's latest run is `WAITING_ON_OWNER` and has no successor). `agent_run` notifications appear under Notifications and the channel matrix.

## Operations

- Env: `MASTRA_API_URL`, `CRON_SECRET` (required for both routes), the usual `AUTH_SECRET` for the JWT. Vercel cron: `/api/cron/agent-runs` `* * * * *` (`vercel.json`).
- Mastra side: `assistantRunAgent` must be deployed (mastra PR #73). Its `maxSteps: 12` is what keeps a run inside the 300 s function.
- Migrations: `20261009200000_assistant_external_agent_principal` (Assistant → External agent, with backfill), `20261010090000_agent_runs`, `20261010100000_agent_run_live_unique`.

## Testing

- Unit (mocked Prisma): `services/agentRuns/__tests__/*` (enqueue/coalescing/resume, dispatch claim + JWT + finish, events seq + runner batches, sweep, finish hook, include, `presentation` for waiting-for-runner), `routers/__tests__/mastraRunCallbacks.test.ts`, `agentRunCancel.test.ts`, `agentRunRunner.test.ts` (V2 runner surface), `agentRunListForAction.test.ts`, `notifications/emit/__tests__/agentRunNotification.test.ts`.
- E2E: `e2e/agent-run.spec.ts` runs a Mastra **stub** on port 4199 (the Playwright dev server is started with `MASTRA_API_URL` pointing at it and `CRON_SECRET=e2e-cron-secret`, see `playwright.config.ts`), assigns the fixture Assistant, kicks the dispatcher, and asserts the ring. The assign mutation's own `after()` kick reaches the same server (`localhost:$PORT`) and usually claims the run first, so the spec accepts either dispatcher winning and asserts on the outcome. It then checks one stub call, `SUCCEEDED`, the pill flip, the stub's `reportProgress` callback and the transcript. `e2e/assign-to-assistant.spec.ts` covers the picker.
- Not covered automatically: a run against a real Mastra.

## Extending

- **A new run tool** = a tool in the mastra repo's `run-tools.ts` (allow-listed on `assistantRunAgent`) + a `mastra.<name>` procedure here that starts with `requireLiveRunForCaller` and ends with `appendRunEvent`. Add its id to `TOOL_LABELS` in `AgentRunTranscript.tsx`.
- **A new executor** = a value on `AgentExecutor`, a claim path (V2's `agentRun.claim/heartbeat/appendEvents/finish` for `LOCAL_CLI`), and nothing in the UI — the pill and Delegated read the same rows.
