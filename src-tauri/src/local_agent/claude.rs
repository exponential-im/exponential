//! The Claude Code driver: the one file in the shell that names this CLI.
//!
//! It runs the user's own `claude`, signed in by the user, as a child process.
//! It never reads, copies or stores the CLI's credential, never installs the
//! CLI and never signs the user in (ADR-0091 §2). The child inherits the
//! user's environment and finds its own sign-in.
//!
//! Output is `--output-format stream-json`: one JSON object per line.
//!
//! ```text
//! {"type":"system","subtype":"init","session_id":"…","model":"…"}
//! {"type":"assistant","message":{"content":[{"type":"text","text":"…"},{"type":"tool_use","name":"mcp__exponential__comments","input":{…}}]}}
//! {"type":"user","message":{"content":[{"type":"tool_result","content":[{"type":"text","text":"…"}]}]}}
//! {"type":"result","subtype":"success","is_error":false,"result":"…","usage":{…},"total_cost_usd":0.04}
//! ```
//!
//! The parser is tolerant: a line it does not understand becomes nothing, so
//! a new CLI release cannot stall a run. `fixtures/` holds two real sessions.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::driver::{
    AgentEvent, Driver, DriverInfo, DriverState, McpServer, McpTransport, Memory, Next, Session, Stopper, TurnRequest,
    Usage,
};

const BINARY: &str = "claude";

/// The CLI's own name for its web search tool.
const WEB_SEARCH_TOOL: &str = "WebSearch";

/// How long the CLI gets to answer a question about itself.
const STATUS_TIMEOUT: Duration = Duration::from_secs(10);

/// How much of the CLI's stderr an error message carries.
const STDERR_TAIL: usize = 2000;

/// Whether the CLI starts the first turn before the MCP servers have
/// connected. A run needs its tools from the first turn. Unset is not enough:
/// 2.1.218 then gives up on a server after two to three seconds, and a run
/// fails on an app that was slow to answer its first request.
const NONBLOCKING_MCP_ENV: (&str, &str) = ("MCP_CONNECTION_NONBLOCKING", "false");

/// How long that wait lasts, in milliseconds. The CLI's own limit let a server
/// that took 8 seconds go.
const MCP_CONNECT_WAIT_ENV: (&str, &str) = ("MCP_CONNECT_TIMEOUT_MS", "30000");

/// The CLI can hold MCP tools back and hand them out through a built-in
/// search tool. `--tools` removes that built-in with the rest, and the session
/// then has no MCP tools at all (seen on 2.1.218). With the search off, the
/// CLI connects the servers and loads their tools before the first turn, so
/// the first line says for certain whether the session has its tools.
const TOOL_SEARCH_ENV: (&str, &str) = ("ENABLE_TOOL_SEARCH", "false");

#[derive(Default)]
pub struct ClaudeCode {
    /// Where the binary is and the `PATH` it needs, once found.
    located: Mutex<Option<Located>>,
}

/// The binary and the login shell's `PATH`.
///
/// A Mac app started from Finder gets a bare `PATH`, so the binary is looked up
/// through the user's login shell. The same `PATH` goes to the child: the CLI
/// is often a script that needs its own interpreter on the path.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Located {
    binary: PathBuf,
    path_env: String,
}

impl ClaudeCode {
    fn locate(&self) -> Option<Located> {
        let mut cached = self.located.lock().expect("driver mutex poisoned");
        // A binary that has gone away since the last look must be found again.
        if cached.as_ref().is_some_and(|l| l.binary.is_file()) {
            return cached.clone();
        }
        *cached = locate_through_login_shell();
        cached.clone()
    }
}

/// `zsh -lc 'command -v claude'`, plus the shell's `PATH`.
///
/// A login shell reads the user's profile. Some setups add their paths only in
/// the interactive files, so an interactive login shell is the second try.
fn locate_through_login_shell() -> Option<Located> {
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_owned());
    let script = format!("command -v {BINARY} && printf '%s\\n' \"$PATH\"");
    ["-lc", "-lic"].iter().find_map(|flags| {
        let output = Command::new(&shell)
            .args([flags, script.as_str()])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        parse_located(&String::from_utf8_lossy(&output.stdout))
    })
}

/// The last two lines the lookup printed: the binary, then `PATH`. A profile
/// may print lines of its own before them.
fn parse_located(stdout: &str) -> Option<Located> {
    let mut lines = stdout.lines().rev().filter(|l| !l.trim().is_empty());
    let path_env = lines.next()?.trim().to_owned();
    let binary = PathBuf::from(lines.next()?.trim());
    binary.is_absolute().then_some(Located { binary, path_env })
}

impl Driver for ClaudeCode {
    fn info(&self) -> DriverInfo {
        DriverInfo {
            display_name: "Claude Code",
            install_url: "https://claude.com/product/claude-code",
            sign_in_hint: "Run `claude` in Terminal and sign in.",
        }
    }

    /// Not installed, signed out, or ready. "Signed out" is the CLI's own
    /// word: this asks `claude auth status` and reads its answer. It never
    /// opens the CLI's credential files or the CLI's keychain entry.
    fn detect(&self) -> DriverState {
        let Some(located) = self.locate() else {
            return DriverState::NotInstalled;
        };
        let status = ask(&located, &["auth", "status", "--json"]);
        if !is_signed_in(status.as_ref()) {
            return DriverState::SignedOut;
        }
        let version = ask(&located, &["--version"])
            .filter(|answer| answer.success)
            .and_then(|answer| parse_version(&answer.stdout));
        DriverState::Ready { version }
    }

    fn run_turn(&self, request: TurnRequest) -> Result<Box<dyn Session>, String> {
        let located = self
            .locate()
            .ok_or_else(|| "Claude Code is not installed".to_owned())?;
        let files = SessionFiles::write(&request)?;
        let session = ProcessSession::spawn(&located, &request, files)?;
        Ok(Box::new(session))
    }
}

/// What the CLI printed and whether it exited with success.
struct Answer {
    success: bool,
    stdout: String,
}

/// Run the CLI with `args` and wait a bounded time for its answer. `None` when
/// it could not start or did not finish in time.
fn ask(located: &Located, args: &[&str]) -> Option<Answer> {
    let mut child = Command::new(&located.binary)
        .args(args)
        .current_dir(std::env::temp_dir())
        .env("PATH", &located.path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        let _ = sender.send(text);
    });

    let deadline = Instant::now() + STATUS_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = receiver.recv_timeout(Duration::from_secs(1)).unwrap_or_default();
                return Some(Answer { success: status.success(), stdout });
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// `claude auth status --json` prints `{"loggedIn": true, …}` and exits 0, or
/// `{"loggedIn": false, …}` and exits 1. Only `loggedIn` is read; the account
/// details beside it are dropped here. An answer without that field falls
/// back to the exit code, and no answer at all counts as signed out: the
/// runner must not claim a run it cannot work.
fn is_signed_in(answer: Option<&Answer>) -> bool {
    let Some(answer) = answer else { return false };
    serde_json::from_str::<Value>(answer.stdout.trim())
        .ok()
        .and_then(|status| status.get("loggedIn").and_then(Value::as_bool))
        .unwrap_or(answer.success)
}

/// `2.1.218 (Claude Code)` → `2.1.218`.
fn parse_version(stdout: &str) -> Option<String> {
    stdout
        .split_whitespace()
        .find(|word| word.starts_with(|c: char| c.is_ascii_digit()))
        .map(str::to_owned)
}

/// The MCP config file: only the servers the request lists.
pub(super) fn mcp_config(request: &TurnRequest) -> Value {
    let servers: serde_json::Map<String, Value> = request
        .mcp_servers
        .iter()
        .map(|server| {
            let config = match &server.transport {
                McpTransport::Http { url, headers } => {
                    let headers: serde_json::Map<String, Value> =
                        headers.iter().map(|(name, value)| (name.clone(), Value::String(value.clone()))).collect();
                    json!({ "type": "http", "url": url, "headers": headers })
                }
                McpTransport::Stdio { command, args } => {
                    json!({ "type": "stdio", "command": command, "args": args })
                }
            };
            (server.name.clone(), config)
        })
        .collect();
    json!({ "mcpServers": servers })
}

/// A file that only this user can read. It is deleted when the session that
/// owns it ends.
struct PrivateFile(PathBuf);

impl PrivateFile {
    fn write(path: PathBuf, body: &[u8], what: &str) -> Result<Self, String> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).map_err(|e| format!("could not write {what}: {e}"))?;
        // From here the file exists: the guard deletes it on every way out.
        let written = Self(path);
        file.write_all(body).map_err(|e| format!("could not write {what}: {e}"))?;
        Ok(written)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for PrivateFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// What one session reads from disk and not from its command line. Every
/// account on the machine can read a process's arguments (`ps`), so neither
/// of these goes there:
///
///   * the MCP config, which holds the runner key;
///   * the system prompt, which holds the Assistant's persona and the
///     workspace's instructions.
struct SessionFiles {
    mcp_config: PrivateFile,
    system_prompt: PrivateFile,
}

impl SessionFiles {
    fn write(request: &TurnRequest) -> Result<Self, String> {
        let config = serde_json::to_vec(&mcp_config(request)).map_err(|e| e.to_string())?;
        Ok(Self {
            mcp_config: PrivateFile::write(request.private_dir.join("mcp.json"), &config, "the MCP config")?,
            system_prompt: PrivateFile::write(
                request.private_dir.join("system-prompt.md"),
                request.system_prompt.as_bytes(),
                "the system prompt",
            )?,
        })
    }
}

/// The tools the session may call without a prompt: every tool of each MCP
/// server in the request, and web search. Headless, a tool that is not
/// pre-approved is refused.
fn allowed_tools(request: &TurnRequest) -> String {
    request
        .mcp_servers
        .iter()
        .map(|server| format!("mcp__{}", server.name))
        .chain(std::iter::once(WEB_SEARCH_TOOL.to_owned()))
        .collect::<Vec<_>>()
        .join(",")
}

/// The argument list. The brief is not here: it goes in on stdin, so it never
/// shows in the process list and can never be read as a flag.
///
/// The session's tools are a hard limit that the user's own Claude Code
/// settings cannot widen (ADR-0091 §2):
///
///   * `--strict-mcp-config`: only the servers in the per-run config file. The
///     user's own MCP servers do not load.
///   * `--tools`: web search is the only built-in tool. No shell, no file
///     read, no file edit.
///   * `--setting-sources ""`: no user, project or local settings, so no
///     hooks, no permission rules and no `CLAUDE.md` of the user's. The CLI
///     still finds its own sign-in.
///   * `--disable-slash-commands`: no skills.
///   * `--no-session-persistence`: the session leaves no transcript in the
///     user's own session list. Left out for a conversation, whose next turn
///     resumes this session. The CLI finds a session by its id and by the
///     directory it ran in (checked on 2.1.218), so that directory must stay
///     the same.
///
/// What comes from outside this file goes last, each as ONE argument:
/// `--resume=<session id>`, then the owner's model, `--model=<name>`. The name is free text from Settings: as two arguments, a
/// name that starts with `-` could be read as another flag. In the `=` form
/// Claude Code reads all of it as the model name (checked on 2.1.218 with
/// `--model=--dangerously-skip-permissions` and `--model=-h`). No `--model`
/// at all when there is no override, so the CLI uses its own default.
pub(super) fn build_args(request: &TurnRequest, mcp_config_path: &Path, system_prompt_path: &Path) -> Vec<String> {
    [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--append-system-prompt-file",
        system_prompt_path.to_string_lossy().as_ref(),
        "--mcp-config",
        mcp_config_path.to_string_lossy().as_ref(),
        "--strict-mcp-config",
        "--tools",
        WEB_SEARCH_TOOL,
        "--allowedTools",
        allowed_tools(request).as_str(),
        "--setting-sources",
        "",
        "--disable-slash-commands",
    ]
    .iter()
    .map(|arg| (*arg).to_owned())
    .chain(match &request.memory {
        Memory::OneTurn => Some("--no-session-persistence".to_owned()),
        Memory::Keep => None,
        Memory::Resume(session_id) => Some(format!("--resume={session_id}")),
    })
    .chain(request.model.as_deref().map(|model| format!("--model={model}")))
    .collect()
}

/// What Claude Code says on an assistant line when the API does not know the
/// model, or the account cannot use it. The `result` line that follows has the
/// CLI's own sentence ("There's an issue with the selected model …").
const MODEL_NOT_FOUND: &str = "model_not_found";

/// How the CLI begins its only sentence when it cannot find the session it was
/// to resume. The turn then ends before it starts: exit code 1, no `init` line.
const NO_SUCH_SESSION: &str = "No conversation found with session ID";

/// Added to the CLI's own sentence, so the owner knows where the name came from.
const MODEL_REFUSED_HINT: &str = "Check the Model field in Settings \u{2192} Assistant \u{2192} Delegation, or clear it to use Claude Code's default model.";

/// Turns `stream-json` lines into `AgentEvent`s.
#[derive(Default)]
pub(super) struct StreamParser {
    session_id: Option<String>,
    model: Option<String>,
    /// The MCP servers the session cannot work without.
    required_servers: Vec<String>,
    /// The MCP servers the session can do without. When one does not connect,
    /// the session goes on and the owner is told.
    optional_servers: Vec<String>,
    /// A `result` line arrived: the turn ended in the CLI's own words.
    pub(super) saw_done: bool,
    /// The session cannot do its work and must be stopped now.
    pub(super) must_stop: bool,
    /// The CLI said it cannot use the model it was asked for.
    model_refused: bool,
}

impl StreamParser {
    /// A parser for a session that needs the required ones of `servers`.
    pub(super) fn requiring(servers: &[McpServer]) -> Self {
        let names = |required: bool| {
            servers.iter().filter(|server| server.required == required).map(|server| server.name.clone()).collect()
        };
        Self { required_servers: names(true), optional_servers: names(false), ..Self::default() }
    }

    /// Feed one line. Returns the events it produced, possibly none.
    pub(super) fn feed(&mut self, line: &str) -> Vec<AgentEvent> {
        let Ok(parsed) = serde_json::from_str::<Value>(line.trim()) else {
            return Vec::new();
        };
        match parsed.get("type").and_then(Value::as_str) {
            Some("system") => {
                if parsed.get("subtype").and_then(Value::as_str) != Some("init") {
                    return Vec::new();
                }
                self.session_id = string_at(&parsed, "session_id");
                self.model = string_at(&parsed, "model");
                match self.server_not_connected(&parsed) {
                    Some(message) => {
                        self.must_stop = true;
                        vec![AgentEvent::Error(message)]
                    }
                    None => self.optional_servers_missing(&parsed),
                }
            }
            Some("assistant") => {
                if parsed.get("error").and_then(Value::as_str) == Some(MODEL_NOT_FOUND) {
                    self.model_refused = true;
                }
                assistant_events(&parsed)
            }
            Some("user") => tool_result_events(&parsed),
            Some("result") => self.result_events(&parsed),
            _ => Vec::new(),
        }
    }

    /// The CLI starts the turn even when an MCP server did not connect. The
    /// session would then answer with no way to act, and the run would look
    /// done. Catch it at the first line instead.
    ///
    /// A line that does not report its servers at all passes: a CLI release
    /// that drops the field must not fail every run.
    fn server_not_connected(&self, init: &Value) -> Option<String> {
        self.required_servers.iter().find_map(|required| {
            let status = server_status(init, required)?;
            (status != "connected")
                .then(|| format!("Claude Code could not connect to the {required} tools (MCP server {status})"))
        })
    }

    /// A server that the session can do without, and that did not connect. The session
    /// goes on, but its prompt names those tools, and without a word here the
    /// owner would not learn why the answer ignored them.
    fn optional_servers_missing(&self, init: &Value) -> Vec<AgentEvent> {
        self.optional_servers
            .iter()
            .filter_map(|name| {
                let status = server_status(init, name)?;
                (status != "connected").then(|| {
                    let notice = format!("The {name} tools are not available in this session (MCP server {status}).");
                    eprintln!("[local-agent] {notice}");
                    AgentEvent::Notice(notice)
                })
            })
            .collect()
    }

    fn result_events(&mut self, parsed: &Value) -> Vec<AgentEvent> {
        self.saw_done = true;
        let subtype = parsed.get("subtype").and_then(Value::as_str).unwrap_or_default();
        let is_error =
            parsed.get("is_error").and_then(Value::as_bool) == Some(true) || subtype.starts_with("error");
        let result = string_at(parsed, "result");
        let first_error = parsed.pointer("/errors/0").and_then(Value::as_str);
        if is_error && first_error.is_some_and(|error| error.starts_with(NO_SUCH_SESSION)) {
            return vec![AgentEvent::SessionGone];
        }
        let mut events = Vec::new();
        if is_error {
            let message = string_at(parsed, "error")
                .or_else(|| result.clone())
                .or_else(|| first_error.map(str::to_owned))
                .unwrap_or_else(|| if subtype.is_empty() { "error".to_owned() } else { subtype.to_owned() });
            let message =
                if self.model_refused { format!("{} {MODEL_REFUSED_HINT}", message.trim_end()) } else { message };
            events.push(AgentEvent::Error(message));
        }
        events.push(AgentEvent::Done {
            session_id: self.session_id.clone(),
            model: self.model.clone().or_else(|| first_model_used(parsed)),
            result: if is_error { None } else { result },
            usage: usage_from(parsed),
        });
        events
    }
}

/// What the `init` line says of one MCP server: its status, or "missing" when
/// the line leaves it out. `None` when the line does not report its servers
/// at all: a CLI release that drops the field must not fail every run.
fn server_status<'a>(init: &'a Value, name: &str) -> Option<&'a str> {
    let reported = init.get("mcp_servers")?.as_array()?;
    Some(
        reported
            .iter()
            .find(|server| server.get("name").and_then(Value::as_str) == Some(name))
            .map(|server| server.get("status").and_then(Value::as_str).unwrap_or("unknown"))
            .unwrap_or("missing"),
    )
}

fn string_at(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn content_blocks(parsed: &Value) -> &[Value] {
    parsed
        .pointer("/message/content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn assistant_events(parsed: &Value) -> Vec<AgentEvent> {
    // Older releases send the whole message as one string.
    if let Some(text) = parsed.pointer("/message/content").and_then(Value::as_str) {
        return non_empty_text(text).into_iter().collect();
    }
    content_blocks(parsed)
        .iter()
        .filter_map(|block| match block.get("type").and_then(Value::as_str) {
            Some("text") => non_empty_text(block.get("text").and_then(Value::as_str)?),
            Some("tool_use") => {
                let name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                let (server, tool) = split_tool_name(name);
                Some(AgentEvent::ToolCall {
                    id: string_at(block, "id"),
                    server,
                    tool,
                    input: block.get("input").cloned().unwrap_or(Value::Null),
                })
            }
            _ => None,
        })
        .collect()
}

fn non_empty_text(text: &str) -> Option<AgentEvent> {
    (!text.trim().is_empty()).then(|| AgentEvent::Text(text.to_owned()))
}

/// `mcp__<server>__<tool>` is an MCP tool; anything else is a CLI built-in.
fn split_tool_name(name: &str) -> (Option<String>, String) {
    match name.strip_prefix("mcp__").and_then(|rest| rest.split_once("__")) {
        Some((server, tool)) => (Some(server.to_owned()), tool.to_owned()),
        None => (None, name.to_owned()),
    }
}

fn tool_result_events(parsed: &Value) -> Vec<AgentEvent> {
    content_blocks(parsed)
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"))
        .map(|block| AgentEvent::ToolResult {
            call_id: string_at(block, "tool_use_id"),
            output: tool_result_text(block.get("content")),
            is_error: block.get("is_error").and_then(Value::as_bool) == Some(true),
        })
        .collect()
}

/// A tool result is a string, or a list of blocks whose text parts matter.
fn tool_result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => {
            let texts: Vec<&str> = blocks
                .iter()
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect();
            if texts.is_empty() {
                Value::Array(blocks.clone()).to_string()
            } else {
                texts.join("\n")
            }
        }
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

fn usage_from(parsed: &Value) -> Usage {
    let count = |key: &str| parsed.pointer(&format!("/usage/{key}")).and_then(Value::as_u64);
    let input_parts = [
        count("input_tokens"),
        count("cache_creation_input_tokens"),
        count("cache_read_input_tokens"),
    ];
    Usage {
        input_tokens: input_parts
            .iter()
            .any(Option::is_some)
            .then(|| input_parts.iter().flatten().sum()),
        output_tokens: count("output_tokens"),
        cost_usd: parsed.get("total_cost_usd").and_then(Value::as_f64),
    }
}

fn first_model_used(parsed: &Value) -> Option<String> {
    parsed
        .get("modelUsage")
        .and_then(Value::as_object)
        .and_then(|models| models.keys().next().cloned())
}

/// The command for one turn: the binary, its arguments, where it runs and the
/// three things about its environment that are not the user's own.
fn command_for(located: &Located, request: &TurnRequest, files: &SessionFiles) -> Command {
    let mut command = Command::new(&located.binary);
    command
        .args(build_args(request, files.mcp_config.path(), files.system_prompt.path()))
        .current_dir(&request.cwd)
        .env("PATH", &located.path_env)
        .env(TOOL_SEARCH_ENV.0, TOOL_SEARCH_ENV.1)
        .env(NONBLOCKING_MCP_ENV.0, NONBLOCKING_MCP_ENV.1)
        .env(MCP_CONNECT_WAIT_ENV.0, MCP_CONNECT_WAIT_ENV.1);
    command
}

/// A running `claude` process and the events its output has produced so far.
struct ProcessSession {
    events: Receiver<AgentEvent>,
    child: Arc<Mutex<Child>>,
    /// Kept so the files live as long as the process and no longer.
    _files: SessionFiles,
}

/// End the process. Safe when it has ended already.
fn kill(child: &Mutex<Child>) {
    if let Ok(mut child) = child.lock() {
        let _ = child.kill();
        let _ = child.try_wait();
    }
}

impl ProcessSession {
    fn spawn(located: &Located, request: &TurnRequest, files: SessionFiles) -> Result<Self, String> {
        let mut child = command_for(located, request, &files)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("could not start Claude Code: {e}"))?;

        // The brief goes in on stdin, then stdin closes so the CLI starts.
        if let Some(mut stdin) = child.stdin.take() {
            let prompt = request.prompt.clone();
            std::thread::spawn(move || {
                let _ = stdin.write_all(prompt.as_bytes());
            });
        }

        let stdout = child.stdout.take().ok_or("Claude Code has no stdout")?;
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = child.stderr.take() {
            let tail = Arc::clone(&stderr_tail);
            std::thread::spawn(move || drain_stderr(stderr, &tail));
        }

        let child = Arc::new(Mutex::new(child));
        let (sender, events) = mpsc::channel();
        let reader_child = Arc::clone(&child);
        let mut parser = StreamParser::requiring(&request.mcp_servers);
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                for event in parser.feed(&line) {
                    if sender.send(event).is_err() {
                        return;
                    }
                }
                if parser.must_stop {
                    // The error is already sent; do not let the turn go on.
                    kill(&reader_child);
                    return;
                }
            }
            // Stdout closed. A process that ended without a `result` line
            // failed in a way only its exit code and stderr can explain.
            let code = wait_for_exit(&reader_child);
            if !parser.saw_done {
                let tail = stderr_tail.lock().map(|t| t.clone()).unwrap_or_default();
                let _ = sender.send(AgentEvent::Error(exit_message(code, &tail)));
            }
        });

        Ok(Self { events, child, _files: files })
    }
}

fn drain_stderr(mut stderr: impl Read, tail: &Mutex<String>) {
    let mut buffer = [0u8; 4096];
    while let Ok(read) = stderr.read(&mut buffer) {
        if read == 0 {
            break;
        }
        let Ok(mut tail) = tail.lock() else { break };
        tail.push_str(&String::from_utf8_lossy(&buffer[..read]));
        if tail.len() > STDERR_TAIL {
            let cut = tail.len() - STDERR_TAIL;
            let cut = (cut..tail.len()).find(|i| tail.is_char_boundary(*i)).unwrap_or(tail.len());
            tail.drain(..cut);
        }
    }
}

/// Wait for the process without holding the lock, so `stop` can still kill it.
fn wait_for_exit(child: &Mutex<Child>) -> Option<i32> {
    for _ in 0..200 {
        if let Ok(mut child) = child.lock() {
            if let Ok(Some(status)) = child.try_wait() {
                return status.code();
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

fn exit_message(code: Option<i32>, stderr_tail: &str) -> String {
    let exit = match code {
        Some(code) => format!("Claude Code exited with code {code}"),
        None => "Claude Code stopped without a result".to_owned(),
    };
    let detail = stderr_tail.trim();
    if detail.is_empty() {
        exit
    } else {
        format!("{exit}: {detail}")
    }
}

impl Session for ProcessSession {
    fn next(&mut self, wait: Duration) -> Next {
        match self.events.recv_timeout(wait) {
            Ok(event) => Next::Event(event),
            Err(RecvTimeoutError::Timeout) => Next::Idle,
            Err(RecvTimeoutError::Disconnected) => Next::Closed,
        }
    }

    fn stop(&mut self) {
        kill(&self.child);
    }

    fn stopper(&self) -> Stopper {
        let child = Arc::clone(&self.child);
        Arc::new(move || kill(&child))
    }
}

impl Drop for ProcessSession {
    /// A session nobody is reading must not leave the CLI running.
    fn drop(&mut self) {
        self.stop();
    }
}

/// Real sessions, recorded with `claude -p --output-format stream-json
/// --verbose` (Claude Code 2.1.221) and scrubbed of paths. The runner's tests
/// replay them through a fake driver.
#[cfg(test)]
pub(super) mod fixtures {
    use super::{AgentEvent, StreamParser};

    /// One question, one answer, no tools.
    pub const PLAIN_ANSWER: &str = include_str!("fixtures/claude_plain_answer.jsonl");
    /// A claimed run that adds a comment through the Exponential MCP server.
    pub const MCP_TOOL_CALL: &str = include_str!("fixtures/claude_mcp_tool_call.jsonl");
    /// A run with `--model=no-such-model-xyz` (Claude Code 2.1.218): the API
    /// answers 404, no tokens are spent, and the turn ends as an error.
    pub const MODEL_REFUSED: &str = include_str!("fixtures/claude_model_refused.jsonl");

    pub fn events_of(fixture: &str) -> Vec<AgentEvent> {
        let mut parser = StreamParser::default();
        fixture.lines().flat_map(|line| parser.feed(line)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::{events_of, MCP_TOOL_CALL, MODEL_REFUSED, PLAIN_ANSWER};
    use super::*;

    fn request() -> TurnRequest {
        TurnRequest {
            system_prompt: "You are Aria.".to_owned(),
            prompt: "Do the work.".to_owned(),
            mcp_servers: vec![McpServer {
                name: "exponential".to_owned(),
                required: true,
                transport: McpTransport::Http {
                    url: "http://localhost:3000/api/mcp".to_owned(),
                    headers: vec![("Authorization".to_owned(), "Bearer exp_agent_test".to_owned())],
                },
            }],
            cwd: PathBuf::from("/tmp/run/scratch"),
            private_dir: PathBuf::from("/tmp/run"),
            model: None,
            memory: Memory::OneTurn,
        }
    }

    fn args_of(request: &TurnRequest) -> Vec<String> {
        build_args(request, Path::new("/tmp/run/mcp.json"), Path::new("/tmp/run/system-prompt.md"))
    }

    #[test]
    fn a_plain_answer_is_one_text_and_a_done() {
        let events = events_of(PLAIN_ANSWER);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0], AgentEvent::Text("The capital of France is Paris.".to_owned()));
        let AgentEvent::Done { session_id, model, result, usage } = &events[1] else {
            panic!("the last event must be Done, got {:?}", events[1]);
        };
        assert!(session_id.as_deref().is_some_and(|id| !id.is_empty()));
        assert_eq!(model.as_deref(), Some("claude-opus-5[1m]"));
        assert_eq!(result.as_deref(), Some("The capital of France is Paris."));
        // 2 uncached + 4246 written to the cache.
        assert_eq!(usage.input_tokens, Some(4248));
        assert_eq!(usage.output_tokens, Some(12));
        assert!(usage.cost_usd.is_some_and(|cost| cost > 0.0));
    }

    #[test]
    fn an_mcp_tool_call_names_its_server_and_tool() {
        let events = events_of(MCP_TOOL_CALL);
        let call = events
            .iter()
            .find_map(|event| match event {
                AgentEvent::ToolCall { id, server, tool, input } => Some((id, server, tool, input)),
                _ => None,
            })
            .expect("the session called one tool");
        assert_eq!(call.1.as_deref(), Some("exponential"));
        assert_eq!(call.2, "comments");
        assert_eq!(call.3["params"]["body"], "Hello from the local agent.");

        let result = events
            .iter()
            .find_map(|event| match event {
                AgentEvent::ToolResult { call_id, output, is_error } => Some((call_id, output, is_error)),
                _ => None,
            })
            .expect("the tool answered");
        assert!(result.1.contains("Hello from the local agent."));
        assert!(!result.2);
        // The result names the call it answers.
        assert!(call.0.is_some());
        assert_eq!(result.0, call.0);
        assert!(matches!(events.last(), Some(AgentEvent::Done { result: Some(_), .. })));
    }

    #[test]
    fn a_built_in_tool_has_no_server() {
        assert_eq!(split_tool_name("WebSearch"), (None, "WebSearch".to_owned()));
        assert_eq!(
            split_tool_name("mcp__my_server__do__thing"),
            (Some("my_server".to_owned()), "do__thing".to_owned())
        );
    }

    #[test]
    fn an_error_result_is_an_error_then_a_done_without_a_result() {
        let mut parser = StreamParser::default();
        let events = parser.feed(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Not signed in"}"#,
        );
        assert_eq!(events[0], AgentEvent::Error("Not signed in".to_owned()));
        assert!(matches!(&events[1], AgentEvent::Done { result: None, .. }));
        assert!(parser.saw_done);
    }

    #[test]
    fn a_session_whose_mcp_server_did_not_connect_is_stopped_at_the_first_line() {
        let init = |servers: &str| {
            format!(r#"{{"type":"system","subtype":"init","session_id":"s","model":"m","mcp_servers":{servers}}}"#)
        };
        let feed = |servers: &str| {
            let mut parser = StreamParser::requiring(&request().mcp_servers);
            let events = parser.feed(&init(servers));
            (events, parser.must_stop)
        };

        assert_eq!(feed(r#"[{"name":"exponential","status":"connected"}]"#), (Vec::new(), false));
        assert_eq!(
            feed(r#"[{"name":"exponential","status":"pending"}]"#),
            (
                vec![AgentEvent::Error(
                    "Claude Code could not connect to the exponential tools (MCP server pending)".to_owned()
                )],
                true
            )
        );
        let (events, must_stop) = feed("[]");
        assert!(must_stop);
        assert!(matches!(&events[0], AgentEvent::Error(message) if message.contains("MCP server missing")));

        // A release that does not report its servers must not fail every run.
        let mut parser = StreamParser::requiring(&request().mcp_servers);
        assert!(parser.feed(r#"{"type":"system","subtype":"init","session_id":"s"}"#).is_empty());
        assert!(!parser.must_stop);
        // Both recorded sessions pass: one has no server to need, one has it.
        let mut parser = StreamParser::requiring(&request().mcp_servers);
        assert!(MCP_TOOL_CALL.lines().all(|line| {
            parser.feed(line);
            !parser.must_stop
        }));
    }

    #[test]
    fn lines_it_does_not_understand_become_nothing() {
        let mut parser = StreamParser::default();
        assert!(parser.feed("not json").is_empty());
        assert!(parser.feed("").is_empty());
        assert!(parser.feed(r#"{"type":"rate_limit_event"}"#).is_empty());
        assert!(parser.feed(r#"{"type":"assistant"}"#).is_empty());
        assert!(!parser.saw_done);
    }

    #[test]
    fn the_mcp_config_lists_only_the_requested_servers() {
        let config = mcp_config(&request());
        assert_eq!(
            config,
            json!({
                "mcpServers": {
                    "exponential": {
                        "type": "http",
                        "url": "http://localhost:3000/api/mcp",
                        "headers": { "Authorization": "Bearer exp_agent_test" },
                    }
                }
            })
        );
    }

    /// The request of a run on a device that has a wiki.
    fn request_with_wiki() -> TurnRequest {
        let mut request = request();
        request.mcp_servers.push(McpServer {
            name: "wiki".to_owned(),
            required: false,
            transport: McpTransport::Stdio {
                command: "/Applications/Shell".to_owned(),
                args: vec!["--wiki-mcp".to_owned(), "--read-only".to_owned()],
            },
        });
        request
    }

    #[test]
    fn a_server_the_cli_starts_itself_is_a_stdio_entry_and_its_tools_are_allowed() {
        let request = request_with_wiki();
        assert_eq!(
            mcp_config(&request)["mcpServers"]["wiki"],
            json!({ "type": "stdio", "command": "/Applications/Shell", "args": ["--wiki-mcp", "--read-only"] })
        );
        assert_eq!(allowed_tools(&request), "mcp__exponential,mcp__wiki,WebSearch");
    }

    #[test]
    fn a_server_the_run_can_do_without_does_not_stop_it() {
        let mut parser = StreamParser::requiring(&request_with_wiki().mcp_servers);
        let init = r#"{"type":"system","subtype":"init","session_id":"s","mcp_servers":[
            {"name":"exponential","status":"connected"},{"name":"wiki","status":"failed"}]}"#;
        // The session goes on, and the owner learns why it had no wiki.
        assert_eq!(
            parser.feed(init),
            [AgentEvent::Notice("The wiki tools are not available in this session (MCP server failed).".to_owned())]
        );
        assert!(!parser.must_stop);
    }

    #[test]
    fn a_server_the_run_can_do_without_is_noted_only_when_it_is_not_connected() {
        let init = |servers: &str| format!(r#"{{"type":"system","subtype":"init","session_id":"s"{servers}}}"#);
        let notices = |line: String| StreamParser::requiring(&request_with_wiki().mcp_servers).feed(&line);
        let connected = r#","mcp_servers":[{"name":"exponential","status":"connected"},{"name":"wiki","status":"connected"}]"#;
        assert!(notices(init(connected)).is_empty());
        // A CLI that does not report its servers says nothing about them.
        assert!(notices(init("")).is_empty());
        let left_out = r#","mcp_servers":[{"name":"exponential","status":"connected"}]"#;
        assert_eq!(
            notices(init(left_out)),
            [AgentEvent::Notice("The wiki tools are not available in this session (MCP server missing).".to_owned())]
        );
    }

    #[test]
    fn the_argument_list_locks_the_session_down() {
        let args = build_args(&request(), Path::new("/tmp/run/mcp.json"), Path::new("/tmp/run/system-prompt.md"));
        assert_eq!(
            args,
            [
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                // The persona and the workspace's instructions, from a file.
                "--append-system-prompt-file",
                "/tmp/run/system-prompt.md",
                "--mcp-config",
                "/tmp/run/mcp.json",
                // Only the servers in that file.
                "--strict-mcp-config",
                // Web search is the only built-in tool.
                "--tools",
                "WebSearch",
                "--allowedTools",
                "mcp__exponential,WebSearch",
                // No user, project or local settings.
                "--setting-sources",
                "",
                "--disable-slash-commands",
                "--no-session-persistence",
            ]
        );
    }

    #[test]
    fn with_no_model_override_there_is_no_model_argument() {
        let args = build_args(&request(), Path::new("/tmp/run/mcp.json"), Path::new("/tmp/run/system-prompt.md"));
        assert!(!args.iter().any(|arg| arg.starts_with("--model")));
    }

    #[test]
    fn the_owners_model_goes_last_as_one_argument() {
        let with_model = TurnRequest { model: Some("sonnet".to_owned()), ..request() };
        let args = build_args(&with_model, Path::new("/tmp/run/mcp.json"), Path::new("/tmp/run/system-prompt.md"));
        assert_eq!(args.last().map(String::as_str), Some("--model=sonnet"));
        assert_eq!(args.iter().filter(|arg| arg.starts_with("--model")).count(), 1);
        // Everything before it is the locked-down list, unchanged.
        let plain = build_args(&request(), Path::new("/tmp/run/mcp.json"), Path::new("/tmp/run/system-prompt.md"));
        assert_eq!(args[..args.len() - 1], plain[..]);
    }

    #[test]
    fn a_conversations_session_is_kept_and_resumed_and_still_locked_down() {
        let run = args_of(&request());
        let locked_down = &run[..run.len() - 1];
        assert_eq!(run.last().map(String::as_str), Some("--no-session-persistence"));

        let first = args_of(&TurnRequest { memory: Memory::Keep, ..request() });
        assert_eq!(first, locked_down);

        let next = TurnRequest {
            memory: Memory::Resume("8d1c".to_owned()),
            model: Some("sonnet".to_owned()),
            ..request()
        };
        let next = args_of(&next);
        assert_eq!(next[..locked_down.len()], *locked_down);
        assert_eq!(next[locked_down.len()..], ["--resume=8d1c", "--model=sonnet"]);
    }

    #[test]
    fn a_session_the_cli_no_longer_has_is_not_an_error_of_the_turn() {
        // The whole output of 2.1.218 for `--resume=<an id it does not know>`.
        let line = r#"{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"errors":["No conversation found with session ID: 8d1c"]}"#;
        let mut parser = StreamParser::default();
        assert_eq!(parser.feed(line), [AgentEvent::SessionGone]);
        // So its exit code adds no second message.
        assert!(parser.saw_done);
    }

    #[test]
    fn an_error_that_is_only_in_the_list_is_shown() {
        let line = r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["boom"]}"#;
        assert_eq!(StreamParser::default().feed(line)[0], AgentEvent::Error("boom".to_owned()));
    }

    #[test]
    fn a_model_name_that_looks_like_a_flag_stays_the_model_name() {
        for name in ["--dangerously-skip-permissions", "-h", "--tools=Bash"] {
            let request = TurnRequest { model: Some(name.to_owned()), ..request() };
            let args = build_args(&request, Path::new("/tmp/run/mcp.json"), Path::new("/tmp/run/system-prompt.md"));
            assert_eq!(args.last(), Some(&format!("--model={name}")));
            // Never a separate argument the CLI could read as a flag.
            assert!(!args.iter().any(|arg| arg == name), "{name} reached the argument list on its own");
        }
    }

    #[test]
    fn a_refused_model_ends_the_turn_as_an_error_the_owner_can_act_on() {
        let events = events_of(MODEL_REFUSED);
        let error = events
            .iter()
            .find_map(|event| match event {
                AgentEvent::Error(message) => Some(message.clone()),
                _ => None,
            })
            .expect("a refused model is an error");
        assert!(error.starts_with("There's an issue with the selected model (no-such-model-xyz)."), "{error}");
        assert!(error.ends_with(MODEL_REFUSED_HINT), "{error}");
        let Some(AgentEvent::Done { result, usage, .. }) = events.last() else {
            panic!("the turn still ends with a Done");
        };
        assert_eq!(result, &None);
        assert_eq!(usage.output_tokens, Some(0));
    }

    #[test]
    fn an_error_that_is_not_about_the_model_gets_no_model_hint() {
        let mut parser = StreamParser::default();
        let events = parser.feed(r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom"}"#);
        assert_eq!(events[0], AgentEvent::Error("boom".to_owned()));
    }

    #[test]
    fn the_session_runs_in_the_scratch_directory_with_its_tools_loaded_up_front() {
        use std::ffi::OsStr;
        let located = Located {
            binary: PathBuf::from("/Users/me/.local/bin/claude"),
            path_env: "/Users/me/.local/bin:/usr/bin".to_owned(),
        };
        let dir = std::env::temp_dir().join(format!("exp-local-agent-command-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let request = TurnRequest { private_dir: dir.clone(), ..request() };
        let files = SessionFiles::write(&request).unwrap();
        let command = command_for(&located, &request, &files);

        let args: Vec<&OsStr> = command.get_args().collect();
        assert!(args.contains(&dir.join("mcp.json").as_os_str()));
        assert!(args.contains(&dir.join("system-prompt.md").as_os_str()));
        assert_eq!(command.get_program(), "/Users/me/.local/bin/claude");
        assert_eq!(command.get_current_dir(), Some(Path::new("/tmp/run/scratch")));
        let env: Vec<(&OsStr, Option<&OsStr>)> = command.get_envs().collect();
        assert!(env.contains(&(OsStr::new("PATH"), Some(OsStr::new("/Users/me/.local/bin:/usr/bin")))));
        // Tools load before the first turn, and the turn waits for them.
        assert!(env.contains(&(OsStr::new("ENABLE_TOOL_SEARCH"), Some(OsStr::new("false")))));
        assert!(env.contains(&(OsStr::new("MCP_CONNECTION_NONBLOCKING"), Some(OsStr::new("false")))));
        assert!(env.contains(&(OsStr::new("MCP_CONNECT_TIMEOUT_MS"), Some(OsStr::new("30000")))));
        // Nothing else is set or taken away: the rest is the user's own.
        assert_eq!(env.len(), 4);
        drop(files);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_brief_the_system_prompt_and_the_key_never_reach_the_argument_list() {
        // Every account on the machine can read a process's arguments.
        let args = build_args(&request(), Path::new("/tmp/run/mcp.json"), Path::new("/tmp/run/system-prompt.md"));
        assert!(!args.iter().any(|arg| arg.contains("Do the work.")));
        assert!(!args.iter().any(|arg| arg.contains("You are Aria.")));
        assert!(!args.iter().any(|arg| arg.contains("exp_agent_test")));
    }

    /// What the driver finds on this machine, for the manual check:
    ///
    /// ```bash
    /// cargo test live_detect -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "runs the CLI that is installed on this machine"]
    fn live_detect_reports_this_machine() {
        println!("driver state: {:?}", ClaudeCode::default().detect());
    }

    /// The real CLI with a model it does not know. It costs nothing: the API
    /// answers 404 before any tokens are spent. Needs no app and no key.
    ///
    /// ```sh
    /// cargo test live_refused_model -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "runs the CLI that is installed on this machine"]
    fn live_refused_model_is_an_error_with_the_hint() {
        let root = std::env::temp_dir().join(format!("local-agent-live-model-{}", std::process::id()));
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let request = TurnRequest {
            system_prompt: "Answer in one word.".to_owned(),
            prompt: "Say hi.".to_owned(),
            mcp_servers: Vec::new(),
            cwd: scratch,
            private_dir: root.clone(),
            model: Some("--no-such-model-xyz".to_owned()),
            memory: Memory::OneTurn,
        };
        let mut session = ClaudeCode::default().run_turn(request).expect("the CLI starts");
        let mut events = Vec::new();
        while let Next::Event(event) = session.next(Duration::from_secs(60)) {
            println!("{event:?}");
            events.push(event);
        }
        let _ = std::fs::remove_dir_all(&root);
        let error = events
            .iter()
            .find_map(|event| match event {
                AgentEvent::Error(message) => Some(message.clone()),
                _ => None,
            })
            .expect("a refused model is an error");
        // The `-`-leading name reached the CLI as the model, not as a flag.
        assert!(error.contains("(--no-such-model-xyz)"), "{error}");
        assert!(error.ends_with(MODEL_REFUSED_HINT), "{error}");
    }

    /// The real CLI keeps a conversation, goes on in it under a changed system
    /// prompt, and says so when it does not know a session. Two short turns on
    /// the plan the CLI is signed in to. Needs no app and no key.
    ///
    /// The CLI keeps the transcript of this session with the user's own.
    ///
    /// ```sh
    /// cargo test live_conversation -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "runs the CLI that is installed on this machine"]
    fn live_conversation_goes_on_in_its_session() {
        let root = std::env::temp_dir().join(format!("local-agent-live-chat-{}", std::process::id()));
        let chat_dir = root.join("chat");
        std::fs::create_dir_all(&chat_dir).unwrap();
        let driver = ClaudeCode::default();
        let turn = |memory: Memory, system_prompt: &str, prompt: &str| {
            let request = TurnRequest {
                system_prompt: system_prompt.to_owned(),
                prompt: prompt.to_owned(),
                mcp_servers: Vec::new(),
                cwd: chat_dir.clone(),
                private_dir: root.clone(),
                model: Some("haiku".to_owned()),
                memory,
            };
            let mut session = driver.run_turn(request).expect("the CLI starts");
            let mut events = Vec::new();
            while let Next::Event(event) = session.next(Duration::from_secs(120)) {
                println!("{event:?}");
                events.push(event);
            }
            events
        };
        let done = |events: &[AgentEvent]| match events.last() {
            Some(AgentEvent::Done { session_id: Some(id), result: Some(result), .. }) => (id.clone(), result.clone()),
            other => panic!("the turn must end with an answer, got {other:?}"),
        };

        let (session_id, _) =
            done(&turn(Memory::Keep, "The page your owner has open is: Goals.", "The code word is heron. Say ok."));
        let (resumed_id, answer) = done(&turn(
            Memory::Resume(session_id.clone()),
            "The page your owner has open is: Calendar.",
            "What is the code word, and which page do I have open?",
        ));
        assert_eq!(resumed_id, session_id);
        assert!(answer.to_lowercase().contains("heron"), "{answer}");
        // Each turn's system prompt counts, not only the first one's: it says
        // what is open and what time it is.
        assert!(answer.contains("Calendar"), "{answer}");

        let unknown = Memory::Resume("00000000-0000-4000-8000-000000000000".to_owned());
        assert_eq!(turn(unknown, "", "Hi"), [AgentEvent::SessionGone]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn signed_in_is_the_clis_own_word() {
        let answer = |success: bool, stdout: &str| Answer { success, stdout: stdout.to_owned() };
        let signed_in = answer(true, r#"{"loggedIn": true, "authMethod": "claude.ai", "email": "me@example.test"}"#);
        let signed_out = answer(false, r#"{"loggedIn": false, "authMethod": "none"}"#);

        assert!(is_signed_in(Some(&signed_in)));
        assert!(!is_signed_in(Some(&signed_out)));
        // The field wins over the exit code.
        assert!(!is_signed_in(Some(&answer(true, r#"{"loggedIn": false}"#))));
        // A release that prints something else: the exit code decides.
        assert!(is_signed_in(Some(&answer(true, "Logged in"))));
        assert!(!is_signed_in(Some(&answer(false, "Not logged in"))));
        // No answer in time: the runner must not claim a run.
        assert!(!is_signed_in(None));
    }

    #[test]
    fn the_version_is_the_first_word_that_starts_with_a_digit() {
        assert_eq!(parse_version("2.1.218 (Claude Code)\n").as_deref(), Some("2.1.218"));
        assert_eq!(parse_version("claude 3.0.0-beta.1").as_deref(), Some("3.0.0-beta.1"));
        assert_eq!(parse_version("").as_deref(), None);
    }

    #[test]
    fn the_lookup_reads_the_binary_and_the_path_past_profile_noise() {
        let located = parse_located("Welcome back!\n/Users/me/.local/bin/claude\n/Users/me/.local/bin:/usr/bin\n")
            .expect("two lines are enough");
        assert_eq!(located.binary, PathBuf::from("/Users/me/.local/bin/claude"));
        assert_eq!(located.path_env, "/Users/me/.local/bin:/usr/bin");
        // `command -v` can answer with an alias or a function name.
        assert!(parse_located("claude\n/usr/bin\n").is_none());
        assert!(parse_located("").is_none());
    }

    #[test]
    fn the_session_files_are_owner_only_and_go_with_the_session() {
        let dir = std::env::temp_dir().join(format!("exp-local-agent-mcp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let request = TurnRequest { private_dir: dir.clone(), ..request() };

        let files = SessionFiles::write(&request).unwrap();
        let config = files.mcp_config.path().to_owned();
        let prompt = files.system_prompt.path().to_owned();
        assert_eq!(config, dir.join("mcp.json"));
        assert_eq!(prompt, dir.join("system-prompt.md"));
        let on_disk: Value = serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap();
        assert_eq!(on_disk, mcp_config(&request));
        assert_eq!(std::fs::read_to_string(&prompt).unwrap(), "You are Aria.");
        #[cfg(unix)]
        for path in [&config, &prompt] {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        // A session owns the files; when the session goes, so do they.
        drop(files);
        assert!(!config.exists());
        assert!(!prompt.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
