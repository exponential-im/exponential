# Exponential Beta — Tauri shell

A Tauri v2 macOS shell that loads the Exponential web app and gives it a small
native surface. It exists to probe whether a local-first Exponential is worth
pursuing (feature: *Local-first desktop foray*), **not** to replace the Electron
app in `../electron` — that one is still the shipped desktop app and is untouched
by anything here.

The two shells are deliberately installable side by side: different bundle id
(`im.exponential.beta` vs `im.exponential.app`) and different URL scheme.

## Running it

```bash
npm run dev          # in one terminal — the shell's debug build loads localhost:3000
npm run tauri:dev    # in another
```

Debug builds are hard-wired to `http://localhost:3000` and release builds to
`https://exponential.im`, so a dev build can never silently drive production.

```bash
npm run tauri:build  # release .app in src-tauri/target/release/bundle
```

No signing, notarization, or auto-update — these are personal builds. macOS only;
Windows/Linux get their own go/no-go later.

## Testing sign-in

macOS only routes a custom URL scheme to a **bundled** app, so `exponential-beta://`
deep links — and therefore sign-in — cannot be exercised by `tauri dev` at all.
Build the app, then point it somewhere safe with `EXPONENTIAL_BETA_URL` (the same
escape hatch as Electron's `ELECTRON_PROD_URL`):

```bash
npm run tauri:build
EXPONENTIAL_BETA_URL=http://localhost:3000 \
  "src-tauri/target/release/bundle/macos/Exponential Beta.app/Contents/MacOS/exponential-beta"
```

The env var cannot grant trust — an origin missing from `capabilities/remote.json`
loads as an inert page with no shell commands.

Completing sign-in needs one manual step that no shell can avoid: browsers ask
"Open Exponential Beta?" before handing a custom scheme to the OS. The Electron
shell prompts identically.

## The local wiki

A git-backed folder of markdown the librarian agent maintains, at
`~/Documents/exponential-wiki` by default. Point a build somewhere else with:

```bash
EXPONENTIAL_WIKI_ROOT=/tmp/scratch-wiki npm run tauri:dev
```

The resolved root is settled once at startup and persisted to the Tauri store, so
it survives a restart and cannot change underneath a turn that is halfway through
reading and writing pages.

**There is deliberately no command to change the root from the page.** The wiki
commands are reachable from a remote origin, and a jail whose walls the caller
can move is not a jail — a page-callable setter would turn "read inside the wiki"
into "read anywhere" for any script running on that origin. Configuring the root
is an out-of-band act.

For the same reason, no wiki command reads, writes, deletes or renames a hidden
file or folder, also through a link. `.git/config` can hold a credential, and a
`core.fsmonitor` line written into it would run a command at the next commit.
The app's own git calls also turn off `core.fsmonitor`, the hooks, every
filter that the git config names and every diff program (`diff`, `log` and
`show` get `--no-ext-diff --no-textconv`), and its commits turn off signing.
So git runs no program from the wiki's git config, also when another program
put it there (`wiki.rs`, `git` and `commit_turn`). A filter is turned off by
name. If a name contains `=`, it cannot be, so the app refuses to run git in
that wiki.

`seeds/schema.md` is the wiki's contract: naming, `[[wikilinks]]`, index/log
discipline, and etiquette between multiple agents. It is seeded once and never
overwritten, because the user owns it — editing it is how they change how their
librarian behaves, and other agents (Claude Code, MCP, a local model later) read
it too.

## The local agent

The shell can work an Assistant's assigned Actions, and answer its owner in the
chat, on the owner's own Claude Code
(ADR-0091, `dev-docs/LOCAL_AGENT_SPEC.md`, `CONTEXT.md` **Local agent**). The
code is `src/local_agent/`; `mod.rs` says what each file is for. Only
`claude.rs` names a vendor.

How it works, from the owner's side:

1. Settings → Assistant → "Runs on: My machine" shows a row "This Mac". It says
   whether Claude Code is installed and signed in.
2. "Run on this Mac" makes a runner key and hands it to the shell once. The
   shell keeps it in the macOS Keychain, bound to the shell's own origin. The
   page never gets the secret back. If macOS is told not to let the app read
   the key, the app sends a notification and the row "This Mac" offers "Try
   again". Until then, runs wait in the queue. macOS asks again after each new
   build, because these builds have no Apple developer signature.
3. While the app is open, a thread asks the app for a queued run every 15
   seconds and works one run at a time. A notification names the Action it
   picked up.
4. The run's `claude -p` process works in a new, empty directory in the app's
   cache. It has three sets of tools and no others: the app's MCP server, web
   search, and the local wiki to read. The owner's settings, hooks, skills and
   other MCP servers are not loaded. The CLI waits up to 30 seconds for the
   servers to connect. A run without the app's server fails; a run without the
   wiki server goes on.
5. The pill on the Action shows the tool count. Cancel there stops the process.

### Which model a run uses

The owner can pick a model in Settings → Assistant → Delegation → "Model". The
list holds Claude Code's short names (such as `sonnet`), and "Other…" takes any
name. The app stores it on the Assistant's External agent (`localModel`) and `agentRun.claim` returns it as `model`. The shell reads
no setting of its own: the runner copies `model` into `TurnRequest.model`, and
`claude.rs` adds it as one argument, `--model=<name>`.

- No name (empty or blank): no `--model` argument. Claude Code uses its own
  default.
- Nothing checks the name. The CLI vendor decides which models exist.
- One argument, never two: a name that starts with `-` stays the model name and
  cannot become another flag.
- A name that Claude Code refuses ends the run as FAILED, with the CLI's own
  sentence ("There's an issue with the selected model …") and a pointer to the
  Model field. The API refuses before any tokens are spent.
- A change applies to the next run a runner claims, and to the next chat message.

Check the refusal against the CLI on this machine (no app and no key needed):

```bash
cargo test live_refused_model -- --ignored --nocapture
```

Three rules the code keeps:

- The shell never reads, copies or stores the Claude Code credential, never
  installs the CLI and never signs the user in. It runs the user's own binary
  and reads what it prints.
- The runner key goes to the configured app origin only. A redirect to another
  site is not followed.
- The CLI process does not outlive the app. Quitting stops it and sends no
  `finish`: the app's sweep ends the run.

### A conversation

When the Assistant runs on "My machine" and the CLI is ready, the Assistant drawer
and the full-page chat answer through this device. A badge in the header
says so ("On this Mac · Sonnet"), and says "Hosted" in every other case. When the
owner chose this Mac and it cannot answer, the badge is a warning, and its tooltip
gives the reason. The page asks for one
turn with `local_agent_chat_turn`, and what the session does comes back on the
event `local-agent://chat` (`src/local_agent/chat.rs`).

- A turn is not a run. It has no run tools, and the app does not track it.
- The next turn resumes the CLI's own session. The shell keeps which session has
  which conversation in `chat-sessions.json` in its data folder
  (`src/local_agent/sessions.rs`). When the CLI no longer has the session, the
  shell starts a new one and tells it what was said.
- The page stores each answered turn like any other, with the device's key id and
  the session id in `sourceId`. Another device shows the conversation read-only.
- A conversation has one turn at a time. After 10 minutes without a sign of life
  the shell stops the CLI. Quitting the app stops it too.
- When the page is loaded again during a turn, its answer is lost.

The drawer's agent picker also offers "Local wiki with Claude Code", beside "Local
wiki", which stays hosted. That session gets the wiki and web search, and no tool
of the app. It resumes nothing: each turn is told the whole conversation. Its
turns are not stored in the app and not recorded as usage, because the app says
that the wiki is not sent to its servers. For the same reason, the page does not
tell these messages to another agent in the same thread. The session cannot open a link or a file outside
the wiki, which the hosted librarian can.

### How a session uses the wiki

The shell binary has a second mode, which opens no window and serves the wiki as
an MCP server on stdin and stdout (`src/wiki_mcp.rs`):

```bash
exponential-beta --wiki-mcp --read-only --root /full/path/to/wiki    # an assigned run
exponential-beta --wiki-mcp --read-write --root /full/path/to/wiki   # a conversation
```

The shell puts this command in the session's MCP config, and the CLI starts it. A
device without a wiki folder gets no wiki tools, and a session never creates one.

- The tools are `wiki_list_pages`, `wiki_search` and `wiki_read_page`. Only a
  conversation that the owner drives also gets `wiki_write_page`,
  `wiki_rename_page` and `wiki_delete_page`. In a run these do not exist. The
  mode does not start without one of the two flags.
- A session reads and writes pages only. `.git/config` is inside the folder and
  can hold a credential, and git runs what is in `.git/hooks`. So hidden files
  and files that are not markdown are refused. A link is judged by the file it
  leads to, in every tool. A link that leads to nothing is refused.
- Everything one turn wrote is one commit, named after what the owner asked. The
  shell makes it when the turn ends, also when the turn failed or was stopped
  (`src/local_agent/chat.rs`). Like every wiki commit, it takes in whatever else
  changed in the folder by then.
- The transcript that a run sends to the app names the page that was read. It
  never carries the text of the tool's answer (`src/local_agent/events.rs`).
  Everything else the session writes goes to the app as usual: its own messages
  while it works, its progress notes, its summary, and what it sends to other
  tools.
- The session is told never to quote the wiki in any of those. Nothing enforces
  that: no text is checked for wiki text.
- The wiki server is not required. When it does not connect, the session goes
  on without the wiki tools. A run's transcript then says so. The shell also
  writes it to standard error, which you see only when the app runs from a
  terminal. A conversation does not show it: the session is told to say it
  cannot reach the wiki when the answer needs it.
- What a session reads goes to the CLI's vendor, as everything in a session does.

To try it against a local app without the window, with a signed-in CLI:

```bash
LOCAL_AGENT_SMOKE_URL=http://localhost:3000 \
LOCAL_AGENT_SMOKE_KEY_FILE=/path/to/runner-key.txt \
  cargo test live_smoke -- --ignored --nocapture
```

Run `cargo build` first and add `LOCAL_AGENT_SMOKE_WIKI=/path/to/wiki` to let the
runs read that wiki.

It claims every queued run of that key's Assistant and works each with the real
CLI, on the plan the CLI is signed in to. `live_conversation` with the same
variables has a conversation instead: it remembers, writes a page and commits.
Give it a scratch wiki. Two more ignored tests look at this
machine: `live_detect` (what the driver says about the CLI) and `live_keychain`
(a store, load and forget in the real Keychain).

## Security notes

Answers to the three things reviewers reasonably ask about this shell.

**Does a page on an OAuth provider inherit IPC access?** No. `stays_in_app` keeps
provider domains in-window (otherwise integration connect flows would finish in a
browser tab the app can never hear back from), but Tauri evaluates the capability
against the webview's *current* URL. An origin absent from `remote.urls` gets the
injected global and no granted commands. Verified on a release build: navigating
to `https://github.com` and invoking `desktop_shell_info` returns *"Command
desktop_shell_info not allowed by ACL"*.

**Why is `csp` null?** Because the window loads a *remote* page, and Tauri's CSP
setting governs content Tauri itself serves. The policy that matters for
`exponential.im` is the one that origin sends. Setting a value here would look
like defence and provide none. (The web app not sending a CSP is a real gap, but
it's the web app's to close, and it affects browsers equally.)

**Can the page move the wiki root?** No — see the wiki section above. That is the
one deliberate omission from the command surface.

## Adding a command

Remote pages are not trusted by default, so a new `#[tauri::command]` needs three
edits, and skipping either of the last two fails at runtime with
`Command <name> not allowed by ACL`:

1. Write the command and add it to `generate_handler!` in `src/lib.rs`.
2. Add its name to the `commands(&[...])` list in `build.rs` — this generates an
   `allow-<kebab-case-name>` permission.
3. Grant that permission in `capabilities/remote.json`.
