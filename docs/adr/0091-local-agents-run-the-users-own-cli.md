# Local agents run the user's own CLI, never an Exponential-held subscription

## Status

Accepted — 2026-12-18, when the terms gate (§7) was met for Claude Code. Proposed 2026-12-02
(grilling session). Extends [ADR-0067](0067-assistant-is-an-owned-external-agent.md)
(the `LOCAL_CLI` executor). Leaves [ADR-0065](0065-jev-decides-the-chat-tier.md) §3 untouched: the
hosted Assistant stays Anthropic-direct. The Claude Code driver may leave the internal beta after
a re-read of the terms (§7). The Codex driver may not, as planned.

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
   **Outcome, checked 2026-12-18:**
   - **Claude Code: allowed by the published terms. We did not ask Anthropic for approval.** The
     Claude Code [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) page
     lets a product run Claude Code under these conditions. The product accepts the
     [Commercial Terms](https://www.anthropic.com/legal/commercial-terms). The binary is unmodified
     and keeps every sign-in method. Each user signs in with their own plan or key. The product does
     not pay for, resell or intermediate the usage. It does not collect, store or intermediate
     Claude.ai credentials. It does not use the Claude Code or Anthropic names or logos in its own
     names. The page also says that it does not "prevent an end user from signing in to the
     unmodified Claude Code binary with their own Claude subscription". The Local agent meets each condition (§2). The Agent SDK rule in Context
     forbids an app to offer Claude.ai sign-in itself, which the Local agent does not do.
   - **Why we did not ask.** The page asks for no approval. A private answer could add conditions
     that the published text does not have. The draft question is a comment on ticket
     [#1102](https://www.exponential.im/w/exponential/products/exponential/tickets/1102), if we
     change our mind.
   - **Two points the page does not settle.** Plan limits "assume ordinary, individual usage", and
     assigned runs start in the background, so a heavy user can reach their plan's limit sooner.
     `--setting-sources ""` stops an `apiKeyHelper` in the user's own settings from loading, so a
     user who signs in that way cannot use the Local agent. Neither point changes the binary or
     removes a sign-in method from it.
   - **Re-check.** The terms are a documentation page and can change without notice. Re-read the
     page before the Local agent opens beyond the team, and before each wider release.
   - **Codex: not allowed as planned.** OpenAI's Codex
     [app server page](https://learn.chatgpt.com/docs/app-server) says that its sign-in "has never
     been permitted for commercial or hosted services". An app that uses a person's ChatGPT plan
     must use [Sign in with ChatGPT](https://learn.chatgpt.com/docs/sign-in-with-chatgpt), which
     apps join through a partner waitlist. So the Codex driver (ticket
     [#1101](https://www.exponential.im/w/exponential/products/exponential/tickets/1101)) needs
     Sign in with ChatGPT, or the user's own OpenAI API key. Decide which before #1101 starts.
     OpenAI's general terms of use were not read: their pages refused the automated browser.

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
