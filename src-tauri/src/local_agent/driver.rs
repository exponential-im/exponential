//! The vendor-neutral face of one coding-agent CLI (CONTEXT.md: **Local agent
//! driver**).
//!
//! Everything outside a driver speaks only these types. The runner loop, the
//! IPC commands and Settings never name a CLI: the driver supplies each text
//! that does (`DriverInfo`), and it turns the CLI's own output into
//! `AgentEvent`s. Adding a second CLI is one more `Driver`, nothing else.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

/// Every text that names the CLI. Settings shows these as they are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriverInfo {
    pub display_name: &'static str,
    /// Where the user gets the CLI. The app never installs it for them.
    pub install_url: &'static str,
    /// What the user does to sign in. The app never signs them in.
    pub sign_in_hint: &'static str,
}

/// What the driver found on this machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriverState {
    NotInstalled,
    /// The CLI is there, and by its own account nobody is signed in to it.
    SignedOut,
    Ready { version: Option<String> },
}

impl DriverState {
    pub fn is_ready(&self) -> bool {
        matches!(self, DriverState::Ready { .. })
    }
}

/// One MCP server the session may reach.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServer {
    pub name: String,
    /// The session cannot do its work without this server. When it does not
    /// connect, the driver stops the session and says why.
    pub required: bool,
    pub transport: McpTransport,
}

/// How the CLI reaches an MCP server.
#[derive(Clone, PartialEq, Eq)]
pub enum McpTransport {
    Http {
        url: String,
        /// Request headers. They carry the runner key, so they never reach a log.
        headers: Vec<(String, String)>,
    },
    /// A program the CLI starts and talks to on stdin and stdout.
    Stdio { command: String, args: Vec<String> },
}

impl std::fmt::Debug for McpTransport {
    /// Redacted on purpose: the headers hold the runner key.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Http { url, headers } => f
                .debug_struct("Http")
                .field("url", url)
                .field("headers", &format_args!("<{} redacted>", headers.len()))
                .finish(),
            Self::Stdio { command, args } => {
                f.debug_struct("Stdio").field("command", command).field("args", args).finish()
            }
        }
    }
}

/// What the CLI keeps of a turn's session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Memory {
    /// Nothing: the session is over when the turn is.
    OneTurn,
    /// The session, so a later turn can go on from it. `Done` names it.
    Keep,
    /// Go on from the kept session with this id, and keep it. The CLI may know
    /// its sessions by where they ran, so `cwd` must be the same each time.
    Resume(String),
}

/// One turn for the CLI to work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnRequest {
    /// The persona, the scope's AI instructions and the runner's own rules.
    pub system_prompt: String,
    /// The brief.
    pub prompt: String,
    /// The only MCP servers the session gets.
    pub mcp_servers: Vec<McpServer>,
    pub memory: Memory,
    /// The session's working directory: an empty directory.
    pub cwd: PathBuf,
    /// A directory the session does not work in, for files only the driver
    /// reads (the MCP config, which holds the runner key).
    pub private_dir: PathBuf,
    /// The model the owner asked for, as they typed it. `None` lets the CLI
    /// pick its own default. Nothing checks the name: the CLI refuses one it
    /// does not know, and the driver reports that as an `Error`.
    pub model: Option<String>,
}

/// Token counts the CLI reported for the turn. All optional: a CLI may not
/// report them, and nothing here can check them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Usage {
    /// Every input token, cached or not.
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    /// What the CLI says the turn would have cost. Informational only: the
    /// owner's own plan paid.
    pub cost_usd: Option<f64>,
}

/// What a session did, in the order it did it.
#[derive(Debug, Clone, PartialEq)]
pub enum AgentEvent {
    Text(String),
    ToolCall {
        /// The CLI's own id for this call, when it gives one. The call's
        /// result carries the same id.
        id: Option<String>,
        /// The MCP server the tool belongs to, or `None` for a CLI built-in.
        server: Option<String>,
        tool: String,
        input: Value,
    },
    ToolResult {
        /// The id of the call this result answers, when the CLI gives one.
        call_id: Option<String>,
        output: String,
        is_error: bool,
    },
    /// The turn ended. `result` is the final answer, when there was one.
    Done {
        session_id: Option<String>,
        model: Option<String>,
        result: Option<String>,
        usage: Usage,
    },
    Error(String),
    /// Something the owner should know about the session, in the shell's own
    /// words. It is not the session's text, and the turn goes on.
    Notice(String),
    /// The CLI has no session with the id it was to resume. The turn did not
    /// run, and nothing follows.
    SessionGone,
}

/// What `Session::next` found.
#[derive(Debug, Clone, PartialEq)]
pub enum Next {
    Event(AgentEvent),
    /// Nothing arrived within the wait. The session is still running.
    Idle,
    /// The session ended. No more events will come.
    Closed,
}

/// Stops one session's CLI process, from any thread. Safe to call more than
/// once, and after the session ended.
pub type Stopper = Arc<dyn Fn() + Send + Sync>;

/// One running turn.
pub trait Session: Send {
    /// Wait up to `wait` for the next event.
    fn next(&mut self, wait: Duration) -> Next;
    /// Stop the CLI process. Safe to call more than once.
    fn stop(&mut self);
    /// A way to stop the CLI process from another thread, for the moment the
    /// thread that owns the session is busy and the process must still end.
    fn stopper(&self) -> Stopper;
}

/// One CLI.
pub trait Driver: Send + Sync {
    fn info(&self) -> DriverInfo;
    /// Is the CLI installed and signed in? Reads only what the CLI itself
    /// reports, never its credential files.
    fn detect(&self) -> DriverState;
    fn run_turn(&self, request: TurnRequest) -> Result<Box<dyn Session>, String>;
}
