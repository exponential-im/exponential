//! Working one claimed run: claim, run the CLI, report (ADR-0091 §1).
//!
//! Vendor-neutral by construction: this file knows a `Driver` and a `RunApi`
//! and nothing about any CLI. The app owns run state; the runner only reports.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use super::driver::{AgentEvent, Driver, McpServer, Next, TurnRequest, Usage};
use super::run_api::{
    clip, ApiError, ClaimedRun, FinishInput, FinishStatus, RunApi, MAX_ERROR_CHARS, MAX_SUMMARY_CHARS,
};

/// The name the session knows the app's MCP server by.
pub const MCP_SERVER_NAME: &str = "exponential";

/// How long one wait for the session's next event lasts.
const EVENT_WAIT: Duration = Duration::from_millis(500);

/// What the runner needs to work runs for one instance.
pub struct RunContext<'a> {
    /// The name this device claims under.
    pub runner_id: &'a str,
    /// The instance this shell is pinned to, without a trailing slash.
    pub instance_url: &'a str,
    /// The runner key. It goes to the app as the Bearer token and nowhere else.
    pub runner_key: &'a str,
    /// Where per-run directories are made.
    pub work_root: &'a Path,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunOutcome {
    pub run_id: String,
    pub action_name: String,
    pub status: FinishStatus,
}

/// Claim one run and work it to the end. `Ok(None)` when nothing was queued.
pub fn work_next_run(
    api: &dyn RunApi,
    driver: &dyn Driver,
    context: &RunContext<'_>,
) -> Result<Option<RunOutcome>, ApiError> {
    let Some(run) = api.claim(context.runner_id)? else {
        return Ok(None);
    };
    let outcome = work_run(driver, context, &run);
    api.finish(&run.id, context.runner_id, &outcome)?;
    Ok(Some(RunOutcome {
        run_id: run.id,
        action_name: run.action.name,
        status: outcome.status,
    }))
}

fn failed(error: impl Into<String>) -> FinishInput {
    FinishInput {
        status: FinishStatus::Failed,
        summary: None,
        error: Some(clip(&error.into(), MAX_ERROR_CHARS)),
        usage: None,
    }
}

/// Run the CLI for one claimed run and decide what to report.
fn work_run(driver: &dyn Driver, context: &RunContext<'_>, run: &ClaimedRun) -> FinishInput {
    let dirs = match RunDirs::create(context.work_root, &run.id) {
        Ok(dirs) => dirs,
        Err(e) => return failed(format!("could not make a scratch directory: {e}")),
    };
    let mut session = match driver.run_turn(turn_request(context, run, &dirs)) {
        Ok(session) => session,
        Err(e) => return failed(e),
    };

    let mut last_text: Option<String> = None;
    let mut result: Option<String> = None;
    let mut error: Option<String> = None;
    let mut usage: Option<Value> = None;
    loop {
        match session.next(EVENT_WAIT) {
            Next::Idle => continue,
            Next::Closed => break,
            Next::Event(AgentEvent::Text(text)) => last_text = Some(text),
            Next::Event(AgentEvent::Error(message)) => error = Some(message),
            Next::Event(AgentEvent::Done { model, result: answer, usage: reported, .. }) => {
                result = answer;
                usage = Some(usage_payload(model.as_deref(), &reported));
            }
            Next::Event(AgentEvent::ToolCall { .. } | AgentEvent::ToolResult { .. }) => {}
        }
    }
    drop(session);
    drop(dirs);

    let summary = result.or(last_text).map(|text| clip(&text, MAX_SUMMARY_CHARS));
    match error {
        Some(error) => FinishInput { summary, usage, ..failed(error) },
        None => FinishInput { status: FinishStatus::Succeeded, summary, error: None, usage },
    }
}

/// The session's only way in to the app: its MCP endpoint, as the runner key.
fn turn_request(context: &RunContext<'_>, run: &ClaimedRun, dirs: &RunDirs) -> TurnRequest {
    let join = |role: &str| {
        run.messages
            .iter()
            .filter(|message| message.role == role)
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n\n")
    };
    let brief = join("user");
    TurnRequest {
        system_prompt: join("system"),
        prompt: if brief.trim().is_empty() {
            format!("You have been assigned the action \"{}\".", run.action.name)
        } else {
            brief
        },
        mcp_servers: vec![McpServer {
            name: MCP_SERVER_NAME.to_owned(),
            url: format!("{}/api/mcp", context.instance_url),
            headers: vec![("Authorization".to_owned(), format!("Bearer {}", context.runner_key))],
        }],
        cwd: dirs.scratch.clone(),
        private_dir: dirs.root.clone(),
    }
}

/// What the run records about the model work. The owner's own plan paid, so
/// the cost is the CLI's own estimate and nothing here bills it.
fn usage_payload(model: Option<&str>, usage: &Usage) -> Value {
    let mut payload = json!({ "executor": "LOCAL_CLI" });
    if let Some(model) = model {
        payload["model"] = json!(model);
    }
    if let Some(tokens) = usage.input_tokens {
        payload["inputTokens"] = json!(tokens);
    }
    if let Some(tokens) = usage.output_tokens {
        payload["outputTokens"] = json!(tokens);
    }
    if let Some(cost) = usage.cost_usd {
        payload["cliCostUsd"] = json!(cost);
    }
    payload
}

/// Remove what a run left behind when the app stopped before the run ended:
/// its directory, and with it an MCP config that holds the runner key. Called
/// once at startup, before any run is claimed.
pub fn clear_leftover_runs(work_root: &Path) {
    let _ = std::fs::remove_dir_all(work_root);
}

/// One run's directories: `root` for the driver's own files, `scratch` for the
/// session to work in. Both are new and empty for each run, and both go when
/// this is dropped.
struct RunDirs {
    root: PathBuf,
    scratch: PathBuf,
}

impl RunDirs {
    fn create(work_root: &Path, run_id: &str) -> std::io::Result<Self> {
        // A run id is the app's cuid; keep only what is safe in a file name.
        let safe: String = run_id.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
        let root = work_root.join(format!("run-{safe}"));
        // Left over from a run this device did not finish.
        let _ = std::fs::remove_dir_all(&root);
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&scratch)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(Self { root, scratch })
    }
}

impl Drop for RunDirs {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_agent::claude::fixtures::{events_of, MCP_TOOL_CALL};
    use crate::local_agent::testing::{claimed_run, Call, FakeApi, FakeDriver, TestRoot};

    fn context<'a>(root: &'a TestRoot) -> RunContext<'a> {
        RunContext {
            runner_id: "test-mac",
            instance_url: "http://localhost:3000",
            runner_key: "exp_agent_test",
            work_root: root.path(),
        }
    }

    #[test]
    fn a_recorded_session_finishes_the_run_with_its_summary() {
        let root = TestRoot::new("fixture");
        let api = FakeApi::with_runs(vec![claimed_run("run_1")]);
        let driver = FakeDriver::replaying(vec![events_of(MCP_TOOL_CALL)]);

        let outcome = work_next_run(&api, &driver, &context(&root)).unwrap().unwrap();

        assert_eq!(outcome.status, FinishStatus::Succeeded);
        let calls = api.calls();
        assert_eq!(calls[0], Call::Claim { runner_id: "test-mac".to_owned() });
        let Call::Finish { run_id, runner_id, outcome } = &calls[1] else {
            panic!("the second call must be finish, got {:?}", calls[1]);
        };
        assert_eq!(run_id, "run_1");
        assert_eq!(runner_id, "test-mac");
        assert_eq!(outcome.status, FinishStatus::Succeeded);
        assert!(outcome
            .summary
            .as_deref()
            .is_some_and(|summary| summary.starts_with("Added one comment to the action")));
        assert_eq!(outcome.error, None);
        let usage = outcome.usage.as_ref().expect("the CLI reported usage");
        assert_eq!(usage["executor"], "LOCAL_CLI");
        assert_eq!(usage["model"], "claude-opus-5[1m]");
        assert!(usage["inputTokens"].as_u64().is_some_and(|tokens| tokens > 0));
        assert!(usage["outputTokens"].as_u64().is_some_and(|tokens| tokens > 0));
        assert_eq!(calls.len(), 2);
    }

    #[test]
    fn the_session_gets_the_brief_and_only_the_apps_mcp_server() {
        let root = TestRoot::new("request");
        let api = FakeApi::with_runs(vec![claimed_run("run_1")]);
        let driver = FakeDriver::replaying(vec![events_of(MCP_TOOL_CALL)]);

        work_next_run(&api, &driver, &context(&root)).unwrap();

        let request = driver.requests().remove(0).request;
        assert_eq!(request.system_prompt, "You are Aria.\n\nWorkspace instructions.");
        assert_eq!(request.prompt, "You have been assigned the action \"Say hello\".");
        assert_eq!(
            request.mcp_servers,
            vec![McpServer {
                name: "exponential".to_owned(),
                url: "http://localhost:3000/api/mcp".to_owned(),
                headers: vec![("Authorization".to_owned(), "Bearer exp_agent_test".to_owned())],
            }]
        );
    }

    #[test]
    fn each_run_gets_a_fresh_scratch_directory_that_is_deleted_afterwards() {
        let root = TestRoot::new("scratch");
        // A file a crashed run left in this run's directory must not survive.
        let stale = root.path().join("run-run1").join("scratch");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join("left-over.txt"), "old").unwrap();
        let api = FakeApi::with_runs(vec![claimed_run("run_1"), claimed_run("run_2")]);
        let driver = FakeDriver::replaying(vec![events_of(MCP_TOOL_CALL), events_of(MCP_TOOL_CALL)]);

        work_next_run(&api, &driver, &context(&root)).unwrap();
        work_next_run(&api, &driver, &context(&root)).unwrap();

        let seen = driver.requests();
        assert_eq!(seen.len(), 2);
        for turn in &seen {
            // The session works in an empty directory inside the app's own
            // cache, and the driver's private files sit outside it.
            assert!(turn.request.cwd.starts_with(root.path()));
            assert_eq!(turn.cwd_entries, Some(0));
            assert!(turn.request.private_dir.starts_with(root.path()));
            assert_ne!(turn.request.cwd, turn.request.private_dir);
            assert!(!turn.request.private_dir.starts_with(&turn.request.cwd));
            #[cfg(unix)]
            assert_eq!(turn.private_dir_mode, Some(0o700));
        }
        assert_ne!(seen[0].request.cwd, seen[1].request.cwd);
        // Nothing of either run is left.
        assert!(std::fs::read_dir(root.path()).unwrap().next().is_none());
    }

    #[test]
    fn leftovers_of_a_run_the_app_did_not_finish_are_cleared_at_startup() {
        let root = TestRoot::new("leftovers");
        let work_root = root.path().join("local-agent");
        let run = work_root.join("run-abc");
        std::fs::create_dir_all(run.join("scratch")).unwrap();
        std::fs::write(run.join("mcp.json"), "{}").unwrap();

        clear_leftover_runs(&work_root);

        assert!(!run.exists());
        // A work root that was never made is fine too.
        clear_leftover_runs(&work_root);
    }

    #[test]
    fn an_empty_queue_starts_nothing() {
        let root = TestRoot::new("empty");
        let api = FakeApi::with_runs(vec![]);
        let driver = FakeDriver::replaying(vec![]);

        assert_eq!(work_next_run(&api, &driver, &context(&root)), Ok(None));
        assert!(driver.requests().is_empty());
        assert_eq!(api.calls().len(), 1);
    }

    #[test]
    fn a_session_that_cannot_start_fails_the_run_with_the_reason() {
        let root = TestRoot::new("no-start");
        let api = FakeApi::with_runs(vec![claimed_run("run_1")]);
        let driver = FakeDriver::failing_to_start("the CLI is gone");

        let outcome = work_next_run(&api, &driver, &context(&root)).unwrap().unwrap();

        assert_eq!(outcome.status, FinishStatus::Failed);
        let Call::Finish { outcome, .. } = &api.calls()[1] else { panic!("finish expected") };
        assert_eq!(outcome.error.as_deref(), Some("the CLI is gone"));
    }

    #[test]
    fn an_error_from_the_session_fails_the_run() {
        let root = TestRoot::new("error");
        let api = FakeApi::with_runs(vec![claimed_run("run_1")]);
        let driver = FakeDriver::replaying(vec![vec![
            AgentEvent::Text("Trying.".to_owned()),
            AgentEvent::Error("Not signed in".to_owned()),
        ]]);

        work_next_run(&api, &driver, &context(&root)).unwrap();

        let Call::Finish { outcome, .. } = &api.calls()[1] else { panic!("finish expected") };
        assert_eq!(outcome.status, FinishStatus::Failed);
        assert_eq!(outcome.error.as_deref(), Some("Not signed in"));
        assert_eq!(outcome.summary.as_deref(), Some("Trying."));
    }
}
