//! The shell binary in its second mode, started as a local agent's CLI starts
//! it: a child process that answers MCP messages on stdin and stdout.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const SHELL: &str = env!("CARGO_BIN_EXE_exponential-beta");

/// How long the server gets for one answer, or to end. A server that hangs
/// fails the test instead of stopping the whole suite.
const PATIENCE: Duration = Duration::from_secs(10);

/// The server process. It is killed when the test ends, also when it fails.
struct Server(Child);

impl Server {
    /// Wait for the server to end by itself, at most `PATIENCE`.
    fn ends(&mut self) -> ExitStatus {
        let deadline = Instant::now() + PATIENCE;
        loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                return status;
            }
            assert!(Instant::now() < deadline, "the server did not end within {PATIENCE:?}");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The lines a child writes, read on a thread so that a wait for one can end.
fn lines_of(output: impl Read + Send + 'static) -> mpsc::Receiver<String> {
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                return;
            }
        }
    });
    receive
}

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

    let mut server = Server(
        Command::new(SHELL)
            .args(["--wiki-mcp", "--read-only", "--root"])
            .arg(&wiki.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut stdin = server.0.stdin.take().unwrap();
    let answers = lines_of(server.0.stdout.take().unwrap());
    let mut ask = |request: Value| -> Value {
        writeln!(stdin, "{request}").unwrap();
        let answer = answers.recv_timeout(PATIENCE).expect("the server did not answer in time");
        serde_json::from_str(&answer).unwrap()
    };

    let hello = ask(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
                            "params": { "protocolVersion": "2025-06-18" } }));
    assert_eq!(hello["result"]["serverInfo"]["name"], "exponential-wiki");
    let page = ask(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                           "params": { "name": "wiki_read_page", "arguments": { "path": "index" } } }));
    assert_eq!(page["result"]["content"][0]["text"], "# Index\n");

    drop(stdin);
    assert!(server.ends().success());
}

#[test]
fn the_shell_does_not_serve_the_wiki_without_the_read_only_flag() {
    let mut server = Server(
        Command::new(SHELL)
            .args(["--wiki-mcp", "--root", "/"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let errors = lines_of(server.0.stderr.take().unwrap());
    assert_eq!(server.ends().code(), Some(2));
    assert!(errors.iter().any(|line| line.contains("--read-only")));
}
