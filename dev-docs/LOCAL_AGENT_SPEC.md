# Local agent ("Run with my Claude Code") — spec

Decisions: [ADR-0091](../docs/adr/0091-local-agents-run-the-users-own-cli.md). Terms: CONTEXT.md
**Local agent**, **Local agent driver**, **Runner device**. Status: agreed 2026-12-02. Slices 1 and
2 are built in the Tauri shell (`src-tauri/src/local_agent/`, see `src-tauri/README.md`, "The local
agent"); "Later" is not built.
Internal beta only until the terms gate (ADR-0091 §7) passes.

## Slice 1 — local runner for assigned runs (Tauri, Claude Code driver)

No web-app changes beyond the Settings button; the server contract (`agentRun.*`,
`assistant.createRunnerKey`, `executor = LOCAL_CLI`) exists.

1. **Driver interface** in the Rust shell: `detect()` (resolve the binary through a login shell,
   `zsh -lc 'command -v claude'`, plus version), `auth_status()`, `run_turn(prompt, persona,
   mcp_config, model?) -> event stream`, `resume(session_id, prompt)`, event translation to
   `text | tool_call | tool_result | done | error`. Claude Code: `claude -p --output-format
   stream-json --strict-mcp-config --mcp-config <file> --allowedTools <exponential + wiki-read +
   web search>`, cwd = a fresh scratch dir. Verify exact flags against the installed CLI.
2. **"Run on this Mac"** in Settings → Assistant → Delegation, shown only in the shell, disabled
   until the driver reports ready (states: not installed + install link, signed out + "run
   `claude` in Terminal", ready + version). Click → page calls `assistant.createRunnerKey`
   (name = device name) → new IPC command hands the secret to the shell → macOS Keychain, with
   the origin it belongs to. Page keeps nothing.
3. **Runner loop** while the app is open: poll `agentRun.claim` every 15 s, one run at a time,
   heartbeat during the run, `appendEvents` from translated events, `finish` with the summary.
   App quit mid-run → the existing `claimedBy` guard requeues. Driver breaks → stop claiming,
   one native notification saying why.
4. **Wiki read access**: the shell serves `wiki_read_page`, `wiki_search`, `wiki_list_pages`
   as a local stdio MCP server (reusing `wiki.rs`'s jail). Run prompt adds: use wiki content to
   inform the work, never quote it into comments. Built in `src-tauri/src/wiki_mcp.rs`. The run's
   transcript names the page and withholds what the wiki tools answered. The session's own
   messages, progress notes, summary and other tools' inputs still go to the app; only the prompt
   rule keeps wiki text out of them. A wiki server that does not connect leaves a line in the
   run's transcript.
5. **Usage**: on finish, `UsageEvent` with `onOwnKey: true`, `costMicros: 0`, reported model and
   tokens, and a local-agent marker (new `source` value or executor field — decide in build).
6. **Waiting runs**: native notification on pickup; a "Run it in the cloud instead" action on a
   waiting `LOCAL_CLI` run (switches that run to Mastra, only when the instance has it).
7. **Model override** (built in #1099): optional "Model" on the Assistant's delegation
   settings (a list of Claude Code's short names, and "Other…" for any name), stored as
   `ExternalAgent.localModel` (blank is `null`) and returned by `agentRun.claim` as `model`. Passed unvalidated as one argument, `--model=<name>`; no
   `--model` when there is none. A name the CLI refuses fails the run with its own message.
   Built in slice 2 for conversations too: the page passes the name with each turn.

Done when: an Action assigned to a `LOCAL_CLI` Assistant is claimed by the Tauri app, worked
through the Exponential MCP on the owner's Claude Code, and finishes with a summary, events,
Agent-run time and an own-key `UsageEvent`.

## Slice 2 — the drawer on the local agent

1. The drawer gets a second transport beside `/api/chat/stream`, chosen by the Assistant's
   "Runs on" setting when the shell's driver is ready; elsewhere it uses Mastra. Header badge
   (`BrainBadge`): "On this Mac · <model>" / "Hosted", with a warning when the owner chose this
   Mac and it cannot answer. Built in `src/lib/chat/chatBrain.ts` (who answers) and
   `streamLocalAgentChat.ts` (the transport). A turn that failed is not tried on the other brain.
2. Transcripts are stored by the app as a thread kind that records device + CLI session id;
   the next turn on that device resumes the session, other devices show it read-only with
   "continue on <device>". Stored as `AiInteractionHistory` rows with `platform: "local-agent"`
   and `sourceId: "<runner key id>:<CLI session id>"`, so there is no migration. Each also writes
   an own-key `UsageEvent` with zero cost (ADR-0091 §5).
3. Drawer turns may write to the wiki (full wiki MCP), committed per turn via `wiki_commit_turn`.
4. Wiki chat can run on the local agent instead of the Mastra librarian when the driver is
   ready; Mastra stays the default. Built as a second entry in the drawer's agent picker. Its
   turns are not stored and not recorded as usage: the app promises that the wiki is not sent to
   its servers, and the answers quote it. The session gets the wiki's tools and none of the app's.

## Later

- Codex driver (`codex exec --json`, `codex exec resume`, MCP via `-c`).
- Electron driver host.
- Self-host: pinned instance picker in the shell, or a headless `exponential runner` CLI.
- Folder access for coding runs — its own decision and ADR (owner-authored Actions only).
