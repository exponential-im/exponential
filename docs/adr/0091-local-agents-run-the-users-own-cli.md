# Local agents run the user's own CLI, never an Exponential-held subscription

## Status

Proposed — 2026-12-02 (grilling session). Extends [ADR-0067](0067-assistant-is-an-owned-external-agent.md)
(the `LOCAL_CLI` executor). Leaves [ADR-0065](0065-jev-decides-the-chat-tier.md) §3 untouched: the
hosted Assistant stays Anthropic-direct. Internal beta only until the terms check below is done.

## Context

People want to run their Assistant on the Claude Pro/Max or ChatGPT plan they already pay for,
and self-hosters want an Assistant without running Mastra. Anthropic's Agent SDK docs say third
parties may not offer claude.ai login or subscription rate limits in their products without
approval, so Exponential cannot sign a user in to Claude and call the model with that token.
Several native apps instead start the user's own, separately signed-in CLI. The `LOCAL_CLI`
executor and the `agentRun.claim/heartbeat/appendEvents/finish` API already exist for exactly
such a runner, and the Tauri shell's local wiki was built to be brain-agnostic ("Claude Code …
can operate the same wiki").

## Decision

1. **The desktop shell runs the user's own CLI** (Claude Code first, Codex second) headless, as
   the Assistant's brain, through a vendor-neutral **Local agent driver** (installed, signed in,
   run, resume, translate events). The Tauri beta ships it first; Electron is a later driver host.
2. **We never touch the credential.** No "Sign in with Claude", no reading or copying the CLI's
   auth, no installing or signing in the CLI for the user, no bundled CLI. Settings shows the
   driver's state; the runner only claims while the driver is ready.
3. **Narrow tools.** A run gets the Exponential MCP tools (runner key), the CLI's web search and
   read-only wiki tools, in an empty scratch directory: no shell, no file edits, no other MCP
   servers. The wiki is served by the shell's jailed wiki commands as a local stdio MCP server;
   writes are allowed only in conversations the owner drives (drawer, wiki chat).
   **Amended 2026-12-15:** the Exponential MCP tools include deletes and `complete_action`, so
   "narrow" needs a server rule as well as a tool list. The app refuses an Assistant, local or
   hosted, any write that closes an Action or deletes a record. It proposes; a person does it. The
   rule follows the Assistant's credential, so a client cannot switch it off (ADR-0071). It lives
   in `src/server/services/access/assistantLimits.ts`. Other External agents are not affected.
4. **Runner devices** hold per-device runner keys in the OS keychain, bound to one origin.
   Queued runs wait for a device; nothing falls back to Mastra unless the owner asks.
5. **Own-key usage.** Local turns and runs write `UsageEvent`s with `onOwnKey: true`, zero cost
   and the reported tokens and model; they never consume the allowance.
6. **Drawer transcripts are stored by the app** like any thread, recording the device and CLI
   session that hold them; other devices see it read-only.
7. **Terms gate.** Before anyone outside the team uses it, the current Anthropic and OpenAI
   terms are checked (ideally confirmed with Anthropic) and the outcome is recorded here.

## Consequences

- Self-hosters on the hosted app's shell are not served yet: the shell's IPC grant is compiled
  for exponential.im. A pinned instance picker or a headless `exponential runner` follows.
- Folder access for coding work (assign a ticket, it edits a repo) is excluded and needs its
  own decision: Action text written by teammates would become commands on the owner's machine.
- Quality and limits are the vendor's: we cannot meter cost or enforce models, only record them.
- The owner can name the model for assigned runs (decided 2026-12-14, ticket #1099): a nullable
  `ExternalAgent.localModel`, returned by `agentRun.claim` as `model`. The shell passes it as one
  argument, `--model=<name>`, without validation, and passes no `--model` when it is null. A name
  the CLI refuses fails the run with the CLI's own message.

## Rejected

- In-app Claude/ChatGPT sign-in: not permitted without approval, and breaks when noticed.
- Bundling the CLI: large, updated on our schedule, and blurs "the user's own CLI".
- Automatic fallback to Mastra when no device is online: silently changes brain and bill, and
  does nothing on installs without Mastra.
