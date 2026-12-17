//! The local wiki as an MCP server, for a local agent's session (ADR-0091 §3).
//!
//! The shell binary has a second mode. Started as
//!
//! ```text
//! exponential-beta --wiki-mcp --read-only|--read-write --root <wiki folder>
//! ```
//!
//! it opens no window. It answers MCP messages on stdin and stdout until stdin
//! closes, so it ends with the CLI that started it. It shares nothing with the
//! running app: the wiki root comes from the command line.
//!
//! Three rules:
//!
//!   * **The command line says whether it can write.** A run gets
//!     `--read-only`: nobody watches it, and it works from text that teammates
//!     wrote. Then there is no write tool to ask for. A conversation that the
//!     owner drives gets `--read-write`. The mode does not start without one of
//!     the two.
//!   * **Jailed.** Every path goes through `wiki::resolve`.
//!   * **Pages only.** `resolve` keeps a path inside the folder, and the folder
//!     also holds files that are not pages: `.git/config` can carry a
//!     credential for the wiki's remote, and a file in `.git/hooks` runs when
//!     the shell commits. So a session reads what the page list shows, and
//!     writes only where that list would show it. A link is judged by the file
//!     it leads to.
//!
//! The server does not commit. One turn can write many pages, and the shell
//! makes one commit of them when the turn ends (`local_agent::chat`).
//!
//! The protocol is JSON-RPC 2.0, one message per line. The server needs four
//! methods of it, which is less code than an MCP library would add.

use std::ffi::OsString;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::wiki::{self, WikiError};

/// The name a session knows this server by.
pub const SERVER_NAME: &str = "wiki";

const MODE_FLAG: &str = "--wiki-mcp";
const READ_ONLY_FLAG: &str = "--read-only";
const READ_WRITE_FLAG: &str = "--read-write";
const ROOT_FLAG: &str = "--root";

/// The protocol versions this server speaks, newest first. What it uses of the
/// protocol is the same in all of them.
const PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// How much of a page one call returns. A CLI refuses a tool result that is
/// too long, and the session then reads nothing. A longer page is read in
/// parts.
const MAX_PAGE_CHARS: usize = 20_000;
/// How much of one matching line a search returns. A paragraph of markdown is
/// often one line.
const MAX_LINE_CHARS: usize = 400;
/// How many pages one listing names.
const MAX_LISTED_PAGES: usize = 1_000;

/// What a session may do with the wiki.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    ReadOnly,
    ReadWrite,
}

impl Access {
    fn flag(self) -> &'static str {
        match self {
            Self::ReadOnly => READ_ONLY_FLAG,
            Self::ReadWrite => READ_WRITE_FLAG,
        }
    }
}

const WRITE_PAGE: &str = "wiki_write_page";
const RENAME_PAGE: &str = "wiki_rename_page";
const DELETE_PAGE: &str = "wiki_delete_page";

/// Whether a call of this tool can change the wiki.
pub fn is_write_tool(tool: &str) -> bool {
    [WRITE_PAGE, RENAME_PAGE, DELETE_PAGE].contains(&tool)
}

/// How to start this server for one wiki.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WikiServer {
    /// The shell's own binary.
    pub binary: PathBuf,
    pub root: PathBuf,
}

impl WikiServer {
    /// The program and its arguments, or `None` when there is no wiki on this
    /// device: a session never creates one.
    ///
    /// The root goes out as its full real path, because the server is started
    /// in another directory.
    pub fn command(&self, access: Access) -> Option<(String, Vec<String>)> {
        let root = self.root.canonicalize().ok().filter(|root| root.is_dir())?;
        Some((
            self.binary.to_str()?.to_owned(),
            vec![
                MODE_FLAG.to_owned(),
                access.flag().to_owned(),
                ROOT_FLAG.to_owned(),
                root.to_str()?.to_owned(),
            ],
        ))
    }
}

/// Run as the wiki server if the command line asks for it, and return the exit
/// code. `None` means this is an ordinary start of the app.
pub fn run_if_asked(args: impl IntoIterator<Item = OsString>) -> Option<i32> {
    let (root, access) = match mode_from_args(args)? {
        Ok(mode) => mode,
        Err(message) => {
            eprintln!("[wiki-mcp] {message}");
            return Some(2);
        }
    };
    match serve(&root, access, std::io::stdin().lock(), std::io::stdout().lock()) {
        Ok(()) => Some(0),
        Err(e) => {
            eprintln!("[wiki-mcp] {e}");
            Some(1)
        }
    }
}

/// The wiki root to serve and what a session may do with it. `None` when the
/// arguments do not ask for this mode.
fn mode_from_args(args: impl IntoIterator<Item = OsString>) -> Option<Result<(PathBuf, Access), String>> {
    let args: Vec<OsString> = args.into_iter().collect();
    let has = |flag: &str| args.iter().any(|arg| arg == flag);
    if !has(MODE_FLAG) {
        return None;
    }
    let access = match (has(READ_ONLY_FLAG), has(READ_WRITE_FLAG)) {
        (true, false) => Access::ReadOnly,
        (false, true) => Access::ReadWrite,
        _ => return Some(Err(format!("{MODE_FLAG} needs one of {READ_ONLY_FLAG} and {READ_WRITE_FLAG}"))),
    };
    let root = args.iter().position(|arg| arg == ROOT_FLAG).and_then(|at| args.get(at + 1)).map(PathBuf::from);
    Some(match root {
        Some(root) if root.is_absolute() => Ok((root, access)),
        _ => Err(format!("{MODE_FLAG} needs {ROOT_FLAG} with a full path")),
    })
}

/// Answer messages until `input` ends.
fn serve(root: &Path, access: Access, mut input: impl BufRead, mut output: impl Write) -> std::io::Result<()> {
    let mut line = Vec::new();
    loop {
        line.clear();
        if input.read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let answer = match serde_json::from_slice::<Value>(&line) {
            Ok(message) => answer(root, access, &message),
            Err(_) => Some(failure(&Value::Null, -32700, "the message is not valid JSON")),
        };
        if let Some(answer) = answer {
            writeln!(output, "{answer}")?;
            output.flush()?;
        }
    }
}

fn success(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn failure(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// The answer to one message, or `None` for a notification.
fn answer(root: &Path, access: Access, message: &Value) -> Option<Value> {
    if !message.is_object() {
        return Some(failure(&Value::Null, -32600, "the message is not a request"));
    }
    let id = message.get("id")?;
    let params = message.get("params").unwrap_or(&Value::Null);
    Some(match message.get("method").and_then(Value::as_str)? {
        "initialize" => success(id, initialize(params)),
        "ping" => success(id, json!({})),
        "tools/list" => success(id, json!({ "tools": tools(access) })),
        "tools/call" => {
            let tool = params.get("name").and_then(Value::as_str).unwrap_or_default();
            let arguments = params.get("arguments").unwrap_or(&Value::Null);
            match call(root, access, tool, arguments) {
                Some(Ok(text)) => success(id, json!({ "content": [{ "type": "text", "text": text }] })),
                Some(Err(reason)) => {
                    success(id, json!({ "content": [{ "type": "text", "text": reason }], "isError": true }))
                }
                None => failure(id, -32602, &format!("Unknown tool: {tool}")),
            }
        }
        _ => failure(id, -32601, "the server does not have this method"),
    })
}

fn initialize(params: &Value) -> Value {
    let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or_default();
    let version = PROTOCOL_VERSIONS.iter().find(|version| **version == asked).unwrap_or(&PROTOCOL_VERSIONS[0]);
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": {} },
        "serverInfo": { "name": "exponential-wiki", "version": env!("CARGO_PKG_VERSION") },
    })
}

fn tools(access: Access) -> Value {
    let tool = |name: &str, description: &str, properties: Value, required: Value| {
        let writes = is_write_tool(name);
        json!({
            "name": name,
            "description": description,
            "inputSchema": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": false,
            },
            "annotations": { "readOnlyHint": !writes, "destructiveHint": writes, "openWorldHint": false },
        })
    };
    let mut tools = vec![
        tool(
            "wiki_list_pages",
            "List the pages of the owner's local wiki, one path per line. `index.md` is the map: read it first.",
            json!({}),
            json!([]),
        ),
        tool(
            "wiki_search",
            "Find pages of the owner's local wiki by text or by file name. The query is matched as one phrase and \
             capital letters do not matter, so one or two words find the most. Returns page paths with the lines \
             that match.",
            json!({ "query": { "type": "string", "description": "The word or phrase to find." } }),
            json!(["query"]),
        ),
        tool(
            "wiki_read_page",
            "Read one page of the owner's local wiki. Pages link to each other as [[people/ada]], which is the page \
             people/ada.md.",
            json!({
                "path": { "type": "string", "description": "The page's path in the wiki, such as people/ada.md." },
                "from_line": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Read on from this line. Only for a page that was cut.",
                },
                "from_char": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Read on from this character of `from_line`. Only for a line that was cut.",
                },
            }),
            json!(["path"]),
        ),
    ];
    if access == Access::ReadWrite {
        tools.extend([
            tool(
                WRITE_PAGE,
                "Create a page of the owner's local wiki, or replace one. `schema.md` says how the wiki is kept: read \
                 it before you write. To change a page, read all of it first, then send the whole new page: what you \
                 leave out is gone.",
                json!({
                    "path": {
                        "type": "string",
                        "description": "The page's path in the wiki, such as people/ada.md. A new folder is made as needed.",
                    },
                    "content": { "type": "string", "description": "The complete markdown of the page." },
                }),
                json!(["path", "content"]),
            ),
            tool(
                RENAME_PAGE,
                "Move a page of the owner's local wiki to a new path. Every [[wikilink]] to it is changed too.",
                json!({
                    "from": { "type": "string", "description": "The page's path now." },
                    "to": { "type": "string", "description": "Its new path. No page may be there yet." },
                }),
                json!(["from", "to"]),
            ),
            tool(
                DELETE_PAGE,
                "Delete one page of the owner's local wiki. Links to it stay. Only when the owner asked for it.",
                json!({ "path": { "type": "string", "description": "The page's path in the wiki." } }),
                json!(["path"]),
            ),
        ]);
    }
    Value::Array(tools)
}

/// Run one tool: its text, or why it could not. `None` for a tool this server
/// does not have.
fn call(root: &Path, access: Access, tool: &str, arguments: &Value) -> Option<Result<String, String>> {
    if is_write_tool(tool) && access != Access::ReadWrite {
        return None;
    }
    let text = |name: &str| {
        arguments.get(name).and_then(Value::as_str).ok_or_else(|| format!("`{name}` is missing or is not text"))
    };
    let run: &dyn Fn() -> Result<String, String> = match tool {
        "wiki_list_pages" => &|| list(root),
        "wiki_search" => &|| search(root, text("query")?),
        "wiki_read_page" => &|| {
            let place = |name: &str| {
                let place = arguments.get(name).and_then(Value::as_u64).unwrap_or(1);
                usize::try_from(place).unwrap_or(usize::MAX)
            };
            let page = page_path(root, text("path")?)?;
            Ok(part_of(&wiki::read_page(root, &page)?, place("from_line"), place("from_char")))
        },
        WRITE_PAGE => &|| {
            let content = text("content")?;
            let page = page_to_write(root, text("path")?)?;
            wiki::write_page(root, &page, content)?;
            Ok(format!("Wrote {page}."))
        },
        RENAME_PAGE => &|| {
            let from = page_path(root, text("from")?)?;
            let to = page_to_write(root, text("to")?)?;
            let renamed = wiki::rename_page(root, &from, &to)?;
            Ok(match renamed.relinked.as_slice() {
                [] => format!("Moved {} to {}. No page linked to it.", renamed.from, renamed.to),
                pages => format!("Moved {} to {}. Changed the links in: {}.", renamed.from, renamed.to, pages.join(", ")),
            })
        },
        DELETE_PAGE => &|| {
            let page = page_path(root, text("path")?)?;
            wiki::delete_page(root, &page)?;
            Ok(format!("Deleted {page}."))
        },
        _ => return None,
    };
    // An unreadable folder lists as an empty one. To the session that would
    // mean "the wiki knows nothing", so say what is wrong instead.
    Some(std::fs::read_dir(root).map_err(|_| "the wiki folder cannot be read".to_owned()).and_then(|_| run()))
}

fn list(root: &Path) -> Result<String, String> {
    let pages = wiki::list_pages(root)?;
    if pages.is_empty() {
        return Ok("The wiki has no pages.".to_owned());
    }
    let mut lines: Vec<String> = pages.iter().take(MAX_LISTED_PAGES).map(|page| page.path.clone()).collect();
    if pages.len() > MAX_LISTED_PAGES {
        lines.push(format!("[{} more pages are not listed. Use wiki_search.]", pages.len() - MAX_LISTED_PAGES));
    }
    Ok(lines.join("\n"))
}

fn search(root: &Path, query: &str) -> Result<String, String> {
    let mut hits = wiki::search(root, query)?;
    if hits.is_empty() {
        return Ok("No page matches.".to_owned());
    }
    for line in hits.iter_mut().flat_map(|hit| hit.lines.iter_mut()) {
        if line.chars().count() > MAX_LINE_CHARS {
            *line = line.chars().take(MAX_LINE_CHARS).chain(std::iter::once('…')).collect();
        }
    }
    serde_json::to_string(&hits).map_err(|e| e.to_string())
}

/// The path of an existing page, or why it is not one.
fn page_path(root: &Path, path: &str) -> Result<String, WikiError> {
    if path.trim().is_empty() {
        return Err(WikiError::BadPath);
    }
    // `people/ada`, as a wikilink names it, is `people/ada.md`. This also means
    // that only markdown files can be read.
    let page = wiki::with_md_extension(path);
    wiki::resolve(root, &page)?;
    if !wiki::leads_to_wiki_content(root, &page) {
        // The page list does not show it, so it is not a page.
        return Err(WikiError::NotFound);
    }
    Ok(page)
}

/// The path to write a page at, or why there can be no page there. After the
/// write, the page list shows it.
fn page_to_write(root: &Path, path: &str) -> Result<String, WikiError> {
    if path.trim().is_empty() {
        return Err(WikiError::BadPath);
    }
    let page = wiki::with_md_extension(path);
    wiki::resolve(root, &page)?;
    if !wiki::can_hold_page(root, &page) {
        return Err(WikiError::BadPath);
    }
    Ok(page)
}

/// The page from character `from_char` of line `from_line` on, both counted
/// from 1. A long page is cut at the end of a line. A line that is longer than
/// a whole part is cut inside, and the note says where to go on.
fn part_of(content: &str, from_line: usize, from_char: usize) -> String {
    let first_line = from_line.max(1);
    let first_char = from_char.max(1);
    let mut part = String::new();
    let mut length = 0;
    for (index, line) in content.split_inclusive('\n').enumerate().skip(first_line - 1) {
        let number = index + 1;
        let start = if number == first_line { first_char } else { 1 };
        let rest = line.chars().skip(start - 1);
        let rest_length = rest.clone().count();
        if length + rest_length <= MAX_PAGE_CHARS {
            part.extend(rest);
            length += rest_length;
            continue;
        }
        let next = if length == 0 {
            part.extend(rest.take(MAX_PAGE_CHARS));
            format!("from_line: {number} and from_char: {}", start + MAX_PAGE_CHARS)
        } else {
            // `from_char` too, or a session could send the one it sent last.
            format!("from_line: {number} and from_char: 1")
        };
        part.push_str(&format!("\n[The page goes on. To read more, use {next}.]"));
        return part;
    }
    if part.is_empty() {
        let from_the_start = first_line == 1 && first_char == 1;
        return if from_the_start { "[The page is empty.]" } else { "[The page has no more text.]" }.to_owned();
    }
    part
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder that holds a wiki with two pages and a git config, and one
    /// file beside the wiki that nothing may reach.
    struct TempWiki(PathBuf);

    const OUTSIDE: &str = "outside-the-wiki";
    const IN_GIT: &str = "token-in-git-config";

    impl TempWiki {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("exp-wiki-mcp-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let wiki = Self(dir);
            wiki.write("index.md", "# Index\n\n- [[people/ada]]\n");
            wiki.write("people/ada.md", "Ada prefers trains to planes.\n");
            wiki.write(".git/config", IN_GIT);
            wiki.write(".git/notes.md", IN_GIT);
            wiki.write("../secret.md", OUTSIDE);
            wiki
        }

        fn root(&self) -> PathBuf {
            self.0.join("wiki")
        }

        fn write(&self, page: &str, content: &str) {
            let path = self.root().join(page);
            std::fs::create_dir_all(self.root()).unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }

        fn call(&self, tool: &str, arguments: Value) -> Result<String, String> {
            call(&self.root(), Access::ReadWrite, tool, &arguments).expect("the server has this tool")
        }

        fn read(&self, page: &str) -> String {
            std::fs::read_to_string(self.root().join(page)).unwrap()
        }

        /// Every file under the folder with its content, to prove that nothing
        /// changed. `None` for a link that leads to nothing.
        fn snapshot(&self) -> Vec<(PathBuf, Option<Vec<u8>>)> {
            fn walk(dir: &Path, out: &mut Vec<(PathBuf, Option<Vec<u8>>)>) {
                for entry in std::fs::read_dir(dir).unwrap().flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        walk(&path, out);
                    } else {
                        out.push((path.clone(), std::fs::read(&path).ok()));
                    }
                }
            }
            let mut files = Vec::new();
            walk(&self.0, &mut files);
            files.sort();
            files
        }
    }

    impl Drop for TempWiki {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    /// Send lines and get the answers, as a client on the other end of stdio.
    fn talk(root: &Path, lines: &[String]) -> Vec<Value> {
        let mut output = Vec::new();
        serve(root, Access::ReadOnly, lines.join("\n").as_bytes(), &mut output).unwrap();
        String::from_utf8(output).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }

    #[test]
    fn a_client_connects_lists_the_tools_and_reads_a_page() {
        let wiki = TempWiki::new("session");
        let answers = talk(
            &wiki.root(),
            &[
                json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize",
                        "params": { "protocolVersion": "2025-06-18", "capabilities": {} } }).to_string(),
                json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string(),
                json!({ "jsonrpc": "2.0", "id": "a", "method": "tools/list" }).to_string(),
                json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                        "params": { "name": "wiki_read_page", "arguments": { "path": "people/ada.md" } } }).to_string(),
            ],
        );

        assert_eq!(answers.len(), 3, "a notification gets no answer");
        assert_eq!(answers[0]["id"], 0);
        assert_eq!(answers[0]["result"]["protocolVersion"], "2025-06-18");
        assert!(answers[0]["result"]["capabilities"]["tools"].is_object());
        assert_eq!(answers[1]["id"], "a");
        assert_eq!(
            answers[2]["result"],
            json!({ "content": [{ "type": "text", "text": "Ada prefers trains to planes.\n" }] })
        );
    }

    #[test]
    fn a_client_with_an_unknown_protocol_version_is_offered_the_newest_one() {
        assert_eq!(initialize(&json!({ "protocolVersion": "2099-01-01" }))["protocolVersion"], PROTOCOL_VERSIONS[0]);
        assert_eq!(initialize(&Value::Null)["protocolVersion"], PROTOCOL_VERSIONS[0]);
    }

    #[test]
    fn a_bad_message_is_answered_and_the_server_goes_on() {
        let wiki = TempWiki::new("bad-message");
        let answers = talk(
            &wiki.root(),
            &[
                "not json".to_owned(),
                "[]".to_owned(),
                String::new(),
                json!({ "jsonrpc": "2.0", "id": 1, "method": "resources/list" }).to_string(),
                json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "nope" } }).to_string(),
                json!({ "jsonrpc": "2.0", "id": 3, "method": "ping" }).to_string(),
            ],
        );
        let codes: Vec<Option<i64>> = answers.iter().map(|answer| answer["error"]["code"].as_i64()).collect();
        assert_eq!(codes, [Some(-32700), Some(-32600), Some(-32601), Some(-32602), None]);
    }

    #[test]
    fn a_run_gets_the_three_tools_that_read_and_a_conversation_also_those_that_write() {
        let names = |access| -> Vec<String> {
            let listed = tools(access);
            let listed = listed.as_array().unwrap();
            for tool in listed {
                let writes = is_write_tool(tool["name"].as_str().unwrap());
                assert_eq!(tool["annotations"]["readOnlyHint"], !writes);
                assert!(access == Access::ReadWrite || !writes);
            }
            listed.iter().map(|tool| tool["name"].as_str().unwrap().to_owned()).collect()
        };
        let read = ["wiki_list_pages", "wiki_search", "wiki_read_page"];
        assert_eq!(names(Access::ReadOnly), read);
        assert_eq!(names(Access::ReadWrite)[..3], read);
        assert_eq!(names(Access::ReadWrite)[3..], ["wiki_write_page", "wiki_rename_page", "wiki_delete_page"]);
    }

    #[test]
    fn a_write_tool_asked_for_by_name_does_not_exist_in_a_run_and_changes_nothing() {
        let wiki = TempWiki::new("read-only");
        let before = wiki.snapshot();
        let arguments = json!({
            "path": "index.md", "content": "overwritten", "from": "index.md", "to": "moved.md", "message": "m",
        });
        for tool in ["wiki_write_page", "wiki_delete_page", "wiki_rename_page", "wiki_commit_turn", "wiki_init"] {
            assert!(call(&wiki.root(), Access::ReadOnly, tool, &arguments).is_none(), "{tool}");
        }
        // The shell commits, also in a conversation.
        for tool in ["wiki_commit_turn", "wiki_init"] {
            assert!(call(&wiki.root(), Access::ReadWrite, tool, &arguments).is_none(), "{tool}");
        }
        wiki.call("wiki_list_pages", json!({})).unwrap();
        wiki.call("wiki_search", json!({ "query": "ada" })).unwrap();
        wiki.call("wiki_read_page", json!({ "path": "index.md" })).unwrap();
        wiki.call("wiki_read_page", json!({ "path": "not-there.md" })).unwrap_err();
        assert_eq!(wiki.snapshot(), before);
    }

    #[test]
    fn a_conversation_writes_moves_and_deletes_a_page() {
        let wiki = TempWiki::new("writes");
        wiki.call("wiki_write_page", json!({ "path": "people/new/grace", "content": "Grace.\n" })).unwrap();
        assert_eq!(wiki.read("people/new/grace.md"), "Grace.\n");
        wiki.call("wiki_write_page", json!({ "path": "people/ada.md", "content": "Ada moved.\n" })).unwrap();
        assert_eq!(wiki.read("people/ada.md"), "Ada moved.\n");

        let moved = wiki.call("wiki_rename_page", json!({ "from": "people/ada", "to": "team/ada" })).unwrap();
        assert_eq!(moved, "Moved people/ada.md to team/ada.md. Changed the links in: index.md.");
        assert!(wiki.read("index.md").contains("[[team/ada]]"));
        let taken = json!({ "from": "team/ada", "to": "index" });
        assert_eq!(wiki.call("wiki_rename_page", taken).unwrap_err(), "a page already exists there");

        wiki.call("wiki_delete_page", json!({ "path": "team/ada.md" })).unwrap();
        assert_eq!(wiki.call("wiki_list_pages", json!({})).unwrap(), "index.md\npeople/new/grace.md");
        assert_eq!(wiki.call("wiki_delete_page", json!({ "path": "people" })).unwrap_err(), "no such page");
    }

    /// Try to write at, move to, move from and delete each path, and prove that
    /// nothing changed.
    fn assert_out_of_reach(wiki: &TempWiki, paths: &[&str]) {
        let before = wiki.snapshot();
        for path in paths {
            for (tool, arguments) in [
                ("wiki_write_page", json!({ "path": path, "content": "overwritten" })),
                ("wiki_rename_page", json!({ "from": "people/ada.md", "to": path })),
                ("wiki_rename_page", json!({ "from": path, "to": "stolen.md" })),
                ("wiki_delete_page", json!({ "path": path })),
            ] {
                let refused = wiki.call(tool, arguments).expect_err(path);
                assert!(!refused.contains(wiki.0.to_str().unwrap()), "{path}: {refused}");
            }
            assert!(wiki.snapshot() == before, "{path} changed something");
        }
    }

    #[test]
    fn nothing_is_written_outside_the_wiki_or_where_the_page_list_does_not_look() {
        let wiki = TempWiki::new("write-jail");
        wiki.write("notes.txt", "plain");
        wiki.write("NOTES2.MD", "shouted");
        let absolute = wiki.0.join("secret.md");
        assert_out_of_reach(
            &wiki,
            &[
                "../secret.md",
                "people/../../new.md",
                absolute.to_str().unwrap(),
                "",
                ".git/notes.md",
                ".git/hooks/new.md",
                ".GIT/notes",
                "./.hidden/page.md",
                "people/.hidden.md",
                "people/",
            ],
        );
        // A name without `.md` is the page of that name, never the file itself.
        wiki.call("wiki_write_page", json!({ "path": "notes.txt", "content": "a page" })).unwrap();
        assert_eq!((wiki.read("notes.txt"), wiki.read("notes.txt.md")), ("plain".to_owned(), "a page".to_owned()));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_does_not_lead_a_write_to_a_file_that_is_not_a_page() {
        let wiki = TempWiki::new("write-links");
        wiki.write("notes.txt", "plain");
        let private = wiki.0.join("private");
        std::fs::create_dir_all(&private).unwrap();
        std::fs::write(private.join("salary.md"), OUTSIDE).unwrap();
        let link = |target: PathBuf, name: &str| {
            std::os::unix::fs::symlink(target, wiki.root().join(name)).unwrap();
        };
        // Links to files: out of the wiki, to a hidden one, to one that is not
        // a page, and to files that are not there yet.
        link(wiki.0.join("secret.md"), "out-link.md");
        link(wiki.root().join(".git/config"), "config-link.md");
        link(wiki.root().join("notes.txt"), "text-link.md");
        link(wiki.0.join("not-yet.md"), "out-later.md");
        link(wiki.root().join(".git/hooks/pre-commit"), "hook-later.md");
        // Links to folders, with a page that is there and one that is not.
        link(private, "private-link");
        link(wiki.root().join(".git"), "history");
        link(wiki.0.join("no-folder"), "folder-later");

        assert_out_of_reach(
            &wiki,
            &[
                "out-link.md",
                "config-link.md",
                "text-link.md",
                "out-later.md",
                "hook-later.md",
                "private-link/salary.md",
                "private-link/new.md",
                "private-link/new/deep.md",
                "history/notes.md",
                "history/new.md",
                "history/hooks/new.md",
                "folder-later/new.md",
            ],
        );
        assert!(!wiki.0.join("not-yet.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_page_or_to_a_folder_of_pages_can_be_written_through() {
        let wiki = TempWiki::new("good-links");
        std::os::unix::fs::symlink(wiki.root().join("people/ada.md"), wiki.root().join("ada-link.md")).unwrap();
        std::os::unix::fs::symlink(wiki.root().join("people"), wiki.root().join("team")).unwrap();

        wiki.call("wiki_write_page", json!({ "path": "ada-link.md", "content": "one" })).unwrap();
        wiki.call("wiki_write_page", json!({ "path": "team/grace.md", "content": "two" })).unwrap();
        assert_eq!((wiki.read("people/ada.md"), wiki.read("people/grace.md")), ("one".to_owned(), "two".to_owned()));

        // Deleting a link leaves the page it leads to.
        wiki.call("wiki_delete_page", json!({ "path": "ada-link.md" })).unwrap();
        assert_eq!(wiki.read("people/ada.md"), "one");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_a_hidden_folder_stays_also_when_it_leads_to_a_page() {
        let wiki = TempWiki::new("hidden-link");
        std::os::unix::fs::symlink(wiki.root().join("people/ada.md"), wiki.root().join(".git/ada.md")).unwrap();

        assert_out_of_reach(&wiki, &[".git/ada.md", "./.git/ada.md"]);
    }

    #[test]
    fn a_file_the_page_list_leaves_out_is_not_overwritten_under_another_case() {
        // The Mac's file system finds `NOTES.MD` under the name `notes.md`.
        let wiki = TempWiki::new("write-capitals");
        wiki.write("NOTES.MD", "shouted");
        let _ = wiki.call("wiki_write_page", json!({ "path": "notes.md", "content": "overwritten" }));
        assert_eq!(wiki.read("NOTES.MD"), "shouted");
    }

    #[test]
    fn no_path_leads_out_of_the_wiki() {
        let wiki = TempWiki::new("jail");
        let absolute = wiki.0.join("secret.md");
        for path in ["../secret.md", "people/../../secret.md", "../secret", absolute.to_str().unwrap(), "/etc/hosts", ""] {
            let refused = wiki.call("wiki_read_page", json!({ "path": path })).unwrap_err();
            assert!(!refused.contains(OUTSIDE), "{path}");
            // The refusal does not say where the wiki is.
            assert!(!refused.contains(wiki.0.to_str().unwrap()), "{path}: {refused}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_points_out_of_the_wiki_is_not_read_listed_or_searched() {
        let wiki = TempWiki::new("symlink");
        std::os::unix::fs::symlink(wiki.0.join("secret.md"), wiki.root().join("page-link.md")).unwrap();
        let folder = wiki.0.join("private");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("salary.md"), OUTSIDE).unwrap();
        std::os::unix::fs::symlink(&folder, wiki.root().join("folder-link")).unwrap();

        for path in ["page-link.md", "folder-link/salary.md"] {
            wiki.call("wiki_read_page", json!({ "path": path })).unwrap_err();
        }
        assert_eq!(wiki.call("wiki_list_pages", json!({})).unwrap(), "index.md\npeople/ada.md");
        // Not by content, and not by the name of a file outside.
        for query in [OUTSIDE, "salary"] {
            assert_eq!(wiki.call("wiki_search", json!({ "query": query })).unwrap(), "No page matches.");
        }
    }

    #[test]
    fn files_that_are_not_pages_cannot_be_read() {
        let wiki = TempWiki::new("not-pages");
        wiki.write("notes.txt", "plain");
        for path in [".git/config", ".git/notes.md", "./.git/notes", ".GIT/notes.md", "notes.txt"] {
            assert_eq!(
                wiki.call("wiki_read_page", json!({ "path": path })).unwrap_err(),
                "no such page",
                "{path}"
            );
        }
        assert_eq!(wiki.call("wiki_search", json!({ "query": IN_GIT })).unwrap(), "No page matches.");
    }

    #[test]
    #[cfg(unix)]
    fn a_link_named_like_a_page_does_not_open_a_file_that_is_not_one() {
        let wiki = TempWiki::new("alias");
        wiki.write("notes.txt", "plain words");
        wiki.write(".git/config", "url = https://user:secret-token@example.test");
        let link = |target: &str, name: &str| {
            std::os::unix::fs::symlink(wiki.root().join(target), wiki.root().join(name)).unwrap();
        };
        link(".git/config", "config-link.md");
        link("notes.txt", "text-link.md");
        link(".git", "history");
        link("people/ada.md", "ada-link.md");

        for path in ["config-link.md", "text-link.md", "history/notes.md"] {
            assert_eq!(wiki.call("wiki_read_page", json!({ "path": path })).unwrap_err(), "no such page", "{path}");
        }
        // Not by content, and not by the name of the link.
        for query in ["secret-token", "plain words", IN_GIT, "config-link", "history"] {
            assert_eq!(wiki.call("wiki_search", json!({ "query": query })).unwrap(), "No page matches.", "{query}");
        }
        // A link to a page is a page.
        assert_eq!(wiki.call("wiki_list_pages", json!({})).unwrap(), "ada-link.md\nindex.md\npeople/ada.md");
    }

    #[test]
    #[cfg(unix)]
    fn a_folder_link_inside_the_wiki_does_not_list_a_page_twice() {
        let wiki = TempWiki::new("loop");
        std::os::unix::fs::symlink(wiki.root(), wiki.root().join("here")).unwrap();
        std::os::unix::fs::symlink(wiki.root(), wiki.root().join("people/back")).unwrap();
        assert_eq!(wiki.call("wiki_list_pages", json!({})).unwrap(), "index.md\npeople/ada.md");
    }

    #[test]
    fn a_file_that_is_not_listed_as_a_page_is_not_read_as_one() {
        // The Mac's file system finds `NOTES.MD` under the name `notes.md`.
        let wiki = TempWiki::new("capitals");
        wiki.write("NOTES.MD", "shouted");
        assert_eq!(wiki.call("wiki_list_pages", json!({})).unwrap(), "index.md\npeople/ada.md");
        assert_eq!(wiki.call("wiki_read_page", json!({ "path": "notes.md" })).unwrap_err(), "no such page");
    }

    #[test]
    fn a_page_can_be_named_as_a_wikilink_names_it() {
        let wiki = TempWiki::new("wikilink");
        assert_eq!(
            wiki.call("wiki_read_page", json!({ "path": "people/ada" })).unwrap(),
            "Ada prefers trains to planes.\n"
        );
    }

    #[test]
    fn a_search_returns_the_pages_and_their_lines() {
        let wiki = TempWiki::new("search");
        let found: Value =
            serde_json::from_str(&wiki.call("wiki_search", json!({ "query": "TRAINS" })).unwrap()).unwrap();
        assert_eq!(
            found,
            json!([{ "path": "people/ada.md", "pathMatched": false, "lines": ["Ada prefers trains to planes."] }])
        );

        wiki.write("long.md", &format!("trains {}", "é".repeat(5_000)));
        let found = wiki.call("wiki_search", json!({ "query": "trains é" })).unwrap();
        assert!(found.chars().count() < 600);
    }

    /// Read a page as a session does: call again with what each note says,
    /// until there is no note. The parts, without the notes.
    fn read_in_parts(wiki: &TempWiki, page: &str) -> Vec<String> {
        let mut parts = Vec::new();
        let mut arguments = json!({ "path": page });
        loop {
            assert!(parts.len() < 20, "the notes do not lead to the end of the page");
            let part = wiki.call("wiki_read_page", arguments.clone()).unwrap();
            assert!(part.chars().count() < MAX_PAGE_CHARS + 100);
            let Some((text, note)) = part.split_once("\n[The page goes on. To read more, use ") else {
                parts.push(part);
                return parts;
            };
            parts.push(text.to_owned());
            for argument in note.trim_end_matches(".]").split(" and ") {
                let (name, value) = argument.split_once(": ").unwrap();
                arguments[name] = json!(value.parse::<u64>().unwrap());
            }
        }
    }

    #[test]
    fn a_long_page_is_read_in_parts_that_add_up_to_the_page() {
        let wiki = TempWiki::new("long");
        let page: String = (1..=2_000).map(|n| format!("line {n} of the log, with some words in it\n")).collect();
        wiki.write("log.md", &page);

        let parts = read_in_parts(&wiki, "log.md");
        assert!(parts.len() > 1);
        // A part ends at the end of a line.
        assert!(parts.iter().all(|part| part.ends_with('\n')));
        assert_eq!(parts.concat(), page);
        assert_eq!(
            wiki.call("wiki_read_page", json!({ "path": "log.md", "from_line": 9_999 })).unwrap(),
            "[The page has no more text.]"
        );
    }

    #[test]
    fn no_text_of_a_line_longer_than_a_part_is_lost() {
        let wiki = TempWiki::new("long-line");
        let full = "é".repeat(MAX_PAGE_CHARS);
        for page in [
            format!("{full}the fact after the cut\nnext\n"),
            // Over several parts, between short lines, and at the end of the page.
            format!("first\n{full}{full}{full}end\nlast\n{full}tail"),
            // The cut falls on the end of the line, and on the end of the page.
            format!("{full}\nnext\n"),
            format!("{full}{full}"),
        ] {
            wiki.write("wide.md", &page);
            assert!(read_in_parts(&wiki, "wide.md").concat() == page, "{} characters", page.chars().count());
        }
    }

    #[test]
    fn a_place_past_the_end_of_a_line_is_the_start_of_the_next_one() {
        assert_eq!(part_of("one\ntwo\n", 1, 99), "two\n");
        assert_eq!(part_of("one\ntwo\n", 2, 99), "[The page has no more text.]");
        assert_eq!(part_of("one\ntwo\n", 0, 0), "one\ntwo\n");
        assert_eq!(part_of("", 1, 1), "[The page is empty.]");
    }

    #[test]
    fn a_wiki_that_cannot_be_read_is_an_error_and_not_an_empty_wiki() {
        let gone = std::env::temp_dir().join("exp-wiki-mcp-does-not-exist");
        for tool in ["wiki_list_pages", "wiki_search", "wiki_read_page", "wiki_write_page"] {
            let arguments = json!({ "query": "x", "path": "x", "content": "x" });
            let refused = call(&gone, Access::ReadWrite, tool, &arguments).unwrap().unwrap_err();
            assert_eq!(refused, "the wiki folder cannot be read");
        }
    }

    #[test]
    fn an_argument_that_is_missing_says_which_one() {
        let wiki = TempWiki::new("arguments");
        assert!(wiki.call("wiki_search", json!({})).unwrap_err().contains("`query`"));
        assert!(wiki.call("wiki_read_page", json!({ "path": 5 })).unwrap_err().contains("`path`"));
        // A page is never emptied because its text was forgotten.
        assert!(wiki.call("wiki_write_page", json!({ "path": "index.md" })).unwrap_err().contains("`content`"));
        assert!(wiki.read("index.md").starts_with("# Index"));
    }

    #[test]
    fn the_command_line_decides_the_mode() {
        // An ordinary start of the app, also with an argument macOS adds.
        assert!(mode_from_args(args(&["exponential-beta"])).is_none());
        assert!(mode_from_args(args(&["exponential-beta", "-psn_0_12345"])).is_none());

        for (flag, access) in [("--read-only", Access::ReadOnly), ("--read-write", Access::ReadWrite)] {
            let full = args(&["exponential-beta", "--wiki-mcp", flag, "--root", "/wiki"]);
            assert_eq!(mode_from_args(full), Some(Ok((PathBuf::from("/wiki"), access))));
        }

        for incomplete in [
            // What a session may do is never a default.
            vec!["exponential-beta", "--wiki-mcp", "--root", "/wiki"],
            vec!["exponential-beta", "--wiki-mcp", "--read-only", "--read-write", "--root", "/wiki"],
            vec!["exponential-beta", "--wiki-mcp", "--read-only"],
            vec!["exponential-beta", "--wiki-mcp", "--read-only", "--root"],
            vec!["exponential-beta", "--wiki-mcp", "--read-only", "--root", "wiki"],
        ] {
            assert!(matches!(mode_from_args(args(&incomplete)), Some(Err(_))), "{incomplete:?}");
        }
    }

    #[test]
    fn the_command_it_writes_is_the_command_it_reads() {
        let wiki = TempWiki::new("command");
        let server = WikiServer { binary: PathBuf::from("/Applications/Shell"), root: wiki.root() };
        let real = wiki.root().canonicalize().unwrap();
        for access in [Access::ReadOnly, Access::ReadWrite] {
            let (program, arguments) = server.command(access).unwrap();
            assert_eq!(program, "/Applications/Shell");
            let read = mode_from_args(arguments.into_iter().map(OsString::from));
            assert_eq!(read, Some(Ok((real.clone(), access))));
        }

        // No wiki on this device: nothing to serve, and nothing is created.
        let none = WikiServer { root: wiki.0.join("no-wiki"), ..server };
        assert_eq!(none.command(Access::ReadWrite), None);
        assert!(!none.root.exists());
    }
}
