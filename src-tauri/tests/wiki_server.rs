//! The shell binary in its second mode, started as a local agent's CLI starts
//! it: a child process that answers MCP messages on stdin and stdout.

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde_json::{json, Value};

const SHELL: &str = env!("CARGO_BIN_EXE_exponential-beta");

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn the_shell_serves_the_wiki_and_ends_when_its_client_goes_away() {
    let wiki = TempDir(std::env::temp_dir().join(format!("exp-wiki-server-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&wiki.0);
    std::fs::create_dir_all(&wiki.0).unwrap();
    std::fs::write(wiki.0.join("index.md"), "# Index\n").unwrap();

    let mut server = Command::new(SHELL)
        .args(["--wiki-mcp", "--read-only", "--root"])
        .arg(&wiki.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = server.stdin.take().unwrap();
    let mut stdout = BufReader::new(server.stdout.take().unwrap()).lines();
    let mut ask = |request: Value| -> Value {
        writeln!(stdin, "{request}").unwrap();
        serde_json::from_str(&stdout.next().unwrap().unwrap()).unwrap()
    };

    let hello = ask(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
                            "params": { "protocolVersion": "2025-06-18" } }));
    assert_eq!(hello["result"]["serverInfo"]["name"], "exponential-wiki");
    let page = ask(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                           "params": { "name": "wiki_read_page", "arguments": { "path": "index" } } }));
    assert_eq!(page["result"]["content"][0]["text"], "# Index\n");

    drop(stdin);
    assert!(server.wait().unwrap().success());
}

#[test]
fn the_shell_does_not_serve_the_wiki_without_the_read_only_flag() {
    let output = Command::new(SHELL).args(["--wiki-mcp", "--root", "/"]).stdin(Stdio::null()).output().unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("--read-only"));
}
