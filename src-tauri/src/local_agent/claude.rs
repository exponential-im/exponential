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
use std::time::Duration;

use serde_json::{json, Value};

use super::driver::{AgentEvent, Driver, DriverInfo, DriverState, Next, Session, TurnRequest, Usage};

const BINARY: &str = "claude";

/// The CLI's own name for its web search tool.
const WEB_SEARCH_TOOL: &str = "WebSearch";

/// How much of the CLI's stderr an error message carries.
const STDERR_TAIL: usize = 2000;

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

    fn detect(&self) -> DriverState {
        match self.locate() {
            Some(_) => DriverState::Ready { version: None },
            None => DriverState::NotInstalled,
        }
    }

    fn run_turn(&self, request: TurnRequest) -> Result<Box<dyn Session>, String> {
        let located = self
            .locate()
            .ok_or_else(|| "Claude Code is not installed".to_owned())?;
        let config_path = write_mcp_config(&request)?;
        let session = ProcessSession::spawn(&located, &request, &config_path)?;
        Ok(Box::new(session))
    }
}

/// The MCP config file: only the servers the request lists.
pub(super) fn mcp_config(request: &TurnRequest) -> Value {
    let servers: serde_json::Map<String, Value> = request
        .mcp_servers
        .iter()
        .map(|server| {
            let headers: serde_json::Map<String, Value> = server
                .headers
                .iter()
                .map(|(name, value)| (name.clone(), Value::String(value.clone())))
                .collect();
            (
                server.name.clone(),
                json!({ "type": "http", "url": server.url, "headers": headers }),
            )
        })
        .collect();
    json!({ "mcpServers": servers })
}

/// Write the config where only this user can read it: it holds the runner key.
fn write_mcp_config(request: &TurnRequest) -> Result<PathBuf, String> {
    let path = request.private_dir.join("mcp.json");
    let body = serde_json::to_vec(&mcp_config(request)).map_err(|e| e.to_string())?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|e| format!("could not write the MCP config: {e}"))?;
    file.write_all(&body)
        .map_err(|e| format!("could not write the MCP config: {e}"))?;
    Ok(path)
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
pub(super) fn build_args(request: &TurnRequest, mcp_config_path: &Path) -> Vec<String> {
    vec![
        "-p".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--verbose".to_owned(),
        "--append-system-prompt".to_owned(),
        request.system_prompt.clone(),
        "--mcp-config".to_owned(),
        mcp_config_path.to_string_lossy().into_owned(),
        "--allowedTools".to_owned(),
        allowed_tools(request),
    ]
}

/// Turns `stream-json` lines into `AgentEvent`s.
#[derive(Default)]
pub(super) struct StreamParser {
    session_id: Option<String>,
    model: Option<String>,
    /// A `result` line arrived: the turn ended in the CLI's own words.
    pub(super) saw_done: bool,
}

impl StreamParser {
    /// Feed one line. Returns the events it produced, possibly none.
    pub(super) fn feed(&mut self, line: &str) -> Vec<AgentEvent> {
        let Ok(parsed) = serde_json::from_str::<Value>(line.trim()) else {
            return Vec::new();
        };
        match parsed.get("type").and_then(Value::as_str) {
            Some("system") => {
                if parsed.get("subtype").and_then(Value::as_str) == Some("init") {
                    self.session_id = string_at(&parsed, "session_id");
                    self.model = string_at(&parsed, "model");
                }
                Vec::new()
            }
            Some("assistant") => assistant_events(&parsed),
            Some("user") => tool_result_events(&parsed),
            Some("result") => self.result_events(&parsed),
            _ => Vec::new(),
        }
    }

    fn result_events(&mut self, parsed: &Value) -> Vec<AgentEvent> {
        self.saw_done = true;
        let subtype = parsed.get("subtype").and_then(Value::as_str).unwrap_or_default();
        let is_error =
            parsed.get("is_error").and_then(Value::as_bool) == Some(true) || subtype.starts_with("error");
        let result = string_at(parsed, "result");
        let mut events = Vec::new();
        if is_error {
            let message = string_at(parsed, "error")
                .or_else(|| result.clone())
                .unwrap_or_else(|| if subtype.is_empty() { "error".to_owned() } else { subtype.to_owned() });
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

/// A running `claude` process and the events its output has produced so far.
struct ProcessSession {
    events: Receiver<AgentEvent>,
    child: Arc<Mutex<Child>>,
}

impl ProcessSession {
    fn spawn(located: &Located, request: &TurnRequest, mcp_config_path: &Path) -> Result<Self, String> {
        let mut child = Command::new(&located.binary)
            .args(build_args(request, mcp_config_path))
            .current_dir(&request.cwd)
            .env("PATH", &located.path_env)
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
        std::thread::spawn(move || {
            let mut parser = StreamParser::default();
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                for event in parser.feed(&line) {
                    if sender.send(event).is_err() {
                        return;
                    }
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

        Ok(Self { events, child })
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
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.try_wait();
        }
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

    pub fn events_of(fixture: &str) -> Vec<AgentEvent> {
        let mut parser = StreamParser::default();
        fixture.lines().flat_map(|line| parser.feed(line)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::{events_of, MCP_TOOL_CALL, PLAIN_ANSWER};
    use super::*;
    use crate::local_agent::driver::McpServer;

    fn request() -> TurnRequest {
        TurnRequest {
            system_prompt: "You are Aria.".to_owned(),
            prompt: "Do the work.".to_owned(),
            mcp_servers: vec![McpServer {
                name: "exponential".to_owned(),
                url: "http://localhost:3000/api/mcp".to_owned(),
                headers: vec![("Authorization".to_owned(), "Bearer exp_agent_test".to_owned())],
            }],
            cwd: PathBuf::from("/tmp/run/scratch"),
            private_dir: PathBuf::from("/tmp/run"),
        }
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
                AgentEvent::ToolCall { server, tool, input } => Some((server, tool, input)),
                _ => None,
            })
            .expect("the session called one tool");
        assert_eq!(call.0.as_deref(), Some("exponential"));
        assert_eq!(call.1, "comments");
        assert_eq!(call.2["params"]["body"], "Hello from the local agent.");

        let result = events
            .iter()
            .find_map(|event| match event {
                AgentEvent::ToolResult { output, is_error } => Some((output, is_error)),
                _ => None,
            })
            .expect("the tool answered");
        assert!(result.0.contains("Hello from the local agent."));
        assert!(!result.1);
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

    #[test]
    fn the_brief_and_the_key_never_reach_the_argument_list() {
        let args = build_args(&request(), Path::new("/tmp/run/mcp.json"));
        assert!(!args.iter().any(|arg| arg.contains("Do the work.")));
        assert!(!args.iter().any(|arg| arg.contains("exp_agent_test")));
        assert!(args.windows(2).any(|pair| pair == ["--mcp-config", "/tmp/run/mcp.json"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--allowedTools", "mcp__exponential,WebSearch"]));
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
    fn the_config_file_is_readable_by_the_owner_only() {
        let dir = std::env::temp_dir().join(format!("exp-local-agent-mcp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let request = TurnRequest { private_dir: dir.clone(), ..request() };
        let path = write_mcp_config(&request).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
