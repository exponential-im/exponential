# The Matrix gateway answers in team rooms that someone linked

## Status

Accepted — 2026-12-17 (PRD "Matrix room relay", page `cmxrvuc7f00fcjv07en14lh9d`). Partly amends
[ADR-0043](0043-matrix-gateway-unencrypted-bot-dms.md): the gateway may now stay in a multi-user room.
Builds on [ADR-0067](0067-assistant-is-an-owned-external-agent.md) (Agent runs),
[ADR-0072](0072-one-assistant-per-person.md) (one Assistant per person) and
[ADR-0091](0091-local-agents-run-the-users-own-cli.md) (local runner).

## Decision

The gateway stays in and acts in a multi-user Matrix room only while the room has an active
**Assistant link**: an inbound `ChannelLink` with `provider: "matrix"` and `kind: "assistant"`. A
room without one keeps ADR-0043's behaviour: the bot posts a notice and leaves. Encrypted rooms are
still refused, linked or not.

In a linked room, a `@zoe` mention from a paired sender goes to **the sender's own Assistant** and to
no other. It becomes a **Room Action**: one per (thread, Assistant), keyed by
`sourceType: "matrix_thread"` and `sourceId: "<roomId>:<rootEventId>:<assistantId>:<scopeId>"`, created as the
sender in the link's workspace and project, and assigned to the Assistant. The ordinary assignment
path queues the **Agent run**: no new run code. The thread's messages are stored in the Room Action
between random content markers.

The app tells the gateway what to post through a **Room outbox** table: one row per change of a Room
run (queued, claimed, not claimed after 60 seconds, waiting on owner, succeeded, failed, timed out,
cancelled). The gateway reads unposted rows every 5 seconds and marks each one posted. The app never
calls the gateway.

A further mention in the same thread becomes a comment on the Room Action and continues the work: it
starts a run from the last one, answers a run that waits on its owner, or joins a queued run. Mentions
that arrive while a run works get one follow-up run when it ends.

A Room run gets no local wiki on the desktop runner, and its brief says that the whole room reads the
answer.

## Why

- **Opt-in per room.** A team room is shared. Turning the relay on is a deliberate act in the app, and
  the screen says where the threads are saved and who can read them.
- **Owner-only addressing.** One person's mention never spends another person's plan or reaches
  another person's data (D-0116 is open for that).
- **An outbox, not a callback.** The rows wait in the app, so a gateway restart loses nothing, and the
  app needs no address for the gateway or retry logic of its own.
- **Reuse.** The Room Action is an ordinary Action, so permissions, Delegated, the pill, Agent-run
  time and "Run it in the cloud instead" work without change.

## Considered options

- **A Switch-style room server** with its own agents (sandbox-quantum/switch). Rejected: a second
  server to run, and it gives agents a shell. We took its content markers, status reactions and
  owner-only addressing.
- **The app posts to Matrix directly** with the workspace's registered server bot. Rejected: that bot
  is poster-only and not the one people mention; two bots in one room would confuse people.
- **A run without an Action.** Rejected, as for every Agent run: the Action is where the work,
  permissions and history live.

## Consequences

- A schema migration: `MatrixRoomOutbox`, and a partial unique index so that two mentions at once make
  one Room Action.
- Assistant links are kept apart from summary links: `resolveChannelLink`, `createChannelLink` and
  `listChannelLinks` ignore `kind: "assistant"`.
- Edited and deleted Matrix messages are not carried over.
- Limiting a Room run's reads to the link's workspace is a prompt rule only, until D-0117 is decided.
