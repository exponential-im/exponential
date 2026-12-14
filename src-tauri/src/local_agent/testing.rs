//! Fakes for the runner's tests: a driver that replays scripted sessions and a
//! run API that records every call.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use super::driver::{AgentEvent, Driver, DriverInfo, DriverState, Next, Session, TurnRequest};
use super::run_api::{ApiError, ClaimedAction, ClaimedRun, FinishInput, Message, RunApi};

/// A claimed run with a persona, workspace instructions and no brief, so the
/// runner's fallback brief shows.
pub fn claimed_run(id: &str) -> ClaimedRun {
    ClaimedRun {
        id: id.to_owned(),
        action: ClaimedAction { name: "Say hello".to_owned() },
        messages: vec![
            Message { role: "system".to_owned(), content: "You are Aria.".to_owned() },
            Message { role: "system".to_owned(), content: "Workspace instructions.".to_owned() },
        ],
    }
}

/// A directory under the system temp directory, removed on drop.
pub struct TestRoot(PathBuf);

impl TestRoot {
    pub fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("exp-local-agent-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("the test root must be creatable");
        Self(path)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Everything the runner asked the app to do, in order.
#[derive(Debug, Clone, PartialEq)]
pub enum Call {
    Claim { runner_id: String },
    Finish { run_id: String, runner_id: String, outcome: FinishInput },
}

#[derive(Default)]
pub struct FakeApi {
    queue: Mutex<VecDeque<ClaimedRun>>,
    calls: Mutex<Vec<Call>>,
}

impl FakeApi {
    pub fn with_runs(runs: Vec<ClaimedRun>) -> Self {
        Self { queue: Mutex::new(runs.into()), ..Self::default() }
    }

    pub fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }
}

impl RunApi for FakeApi {
    fn claim(&self, runner_id: &str) -> Result<Option<ClaimedRun>, ApiError> {
        self.calls.lock().unwrap().push(Call::Claim { runner_id: runner_id.to_owned() });
        Ok(self.queue.lock().unwrap().pop_front())
    }

    fn finish(&self, run_id: &str, runner_id: &str, outcome: &FinishInput) -> Result<(), ApiError> {
        self.calls.lock().unwrap().push(Call::Finish {
            run_id: run_id.to_owned(),
            runner_id: runner_id.to_owned(),
            outcome: outcome.clone(),
        });
        Ok(())
    }
}

/// One turn the runner asked for, and what its directories looked like at
/// that moment. The runner deletes them when the run ends.
#[derive(Debug, Clone)]
pub struct SeenTurn {
    pub request: TurnRequest,
    /// How many entries the working directory held; `None` if it was missing.
    pub cwd_entries: Option<usize>,
    /// The permission bits of the driver's private directory.
    pub private_dir_mode: Option<u32>,
}

/// A driver whose sessions replay scripted events, one script per turn.
pub struct FakeDriver {
    scripts: Mutex<VecDeque<Vec<AgentEvent>>>,
    start_error: Option<String>,
    requests: Mutex<Vec<SeenTurn>>,
    state: Mutex<DriverState>,
    detections: Mutex<usize>,
}

impl FakeDriver {
    pub fn replaying(scripts: Vec<Vec<AgentEvent>>) -> Self {
        Self {
            scripts: Mutex::new(scripts.into()),
            start_error: None,
            requests: Mutex::new(Vec::new()),
            state: Mutex::new(DriverState::Ready { version: Some("1.0.0".to_owned()) }),
            detections: Mutex::new(0),
        }
    }

    /// What `detect` answers from now on.
    pub fn set_state(&self, state: DriverState) {
        *self.state.lock().unwrap() = state;
    }

    /// How many times the runner asked for the driver's state.
    pub fn detections(&self) -> usize {
        *self.detections.lock().unwrap()
    }

    pub fn failing_to_start(reason: &str) -> Self {
        Self { start_error: Some(reason.to_owned()), ..Self::replaying(Vec::new()) }
    }

    /// Every turn the runner asked for.
    pub fn requests(&self) -> Vec<SeenTurn> {
        self.requests.lock().unwrap().clone()
    }
}

impl Driver for FakeDriver {
    fn info(&self) -> DriverInfo {
        DriverInfo {
            display_name: "Fake CLI",
            install_url: "https://example.test/install",
            sign_in_hint: "Run `fake` in Terminal.",
        }
    }

    fn detect(&self) -> DriverState {
        *self.detections.lock().unwrap() += 1;
        self.state.lock().unwrap().clone()
    }

    fn run_turn(&self, request: TurnRequest) -> Result<Box<dyn Session>, String> {
        let cwd_entries = std::fs::read_dir(&request.cwd).ok().map(Iterator::count);
        #[cfg(unix)]
        let private_dir_mode = {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(&request.private_dir).ok().map(|meta| meta.permissions().mode() & 0o777)
        };
        #[cfg(not(unix))]
        let private_dir_mode = None;
        self.requests.lock().unwrap().push(SeenTurn { request, cwd_entries, private_dir_mode });
        if let Some(reason) = &self.start_error {
            return Err(reason.clone());
        }
        let script = self.scripts.lock().unwrap().pop_front().unwrap_or_default();
        Ok(Box::new(FakeSession { events: script.into() }))
    }
}

struct FakeSession {
    events: VecDeque<AgentEvent>,
}

impl Session for FakeSession {
    fn next(&mut self, _wait: Duration) -> Next {
        match self.events.pop_front() {
            Some(event) => Next::Event(event),
            None => Next::Closed,
        }
    }

    fn stop(&mut self) {
        self.events.clear();
    }
}
