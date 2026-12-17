//! Fakes for the runner's tests: a driver that replays scripted sessions and a
//! run API that records every call.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::driver::{AgentEvent, Driver, DriverInfo, DriverState, Next, Session, Stopper, TurnRequest};
use super::notify::{Notice, Notifier};
use super::run_api::{ApiError, ClaimedAction, ClaimedRun, FinishInput, Message, RunApi, RunEvent};
use super::runner::Clock;

/// A claimed run with a persona, workspace instructions and no brief, so the
/// runner's fallback brief shows.
pub fn claimed_run(id: &str) -> ClaimedRun {
    ClaimedRun {
        id: id.to_owned(),
        action: ClaimedAction { name: "Say hello".to_owned(), source: None },
        messages: vec![
            Message { role: "system".to_owned(), content: "You are Aria.".to_owned() },
            Message { role: "system".to_owned(), content: "Workspace instructions.".to_owned() },
        ],
        // The app's own claim event took seq 1.
        next_seq: Some(2),
        model: None,
    }
}

/// Keeps every notification instead of showing it.
#[derive(Default)]
pub struct FakeNotifier {
    sent: Mutex<Vec<Notice>>,
}

impl FakeNotifier {
    pub fn sent(&self) -> Vec<Notice> {
        self.sent.lock().unwrap().clone()
    }
}

impl Notifier for FakeNotifier {
    fn notify(&self, notice: &Notice) {
        self.sent.lock().unwrap().push(notice.clone());
    }
}

impl Notifier for Arc<FakeNotifier> {
    fn notify(&self, notice: &Notice) {
        self.as_ref().notify(notice);
    }
}

/// A clock that moves only when a test's session idles or the runner sleeps.
pub struct FakeClock {
    start: Instant,
    passed: Mutex<Duration>,
}

impl FakeClock {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { start: Instant::now(), passed: Mutex::new(Duration::ZERO) })
    }

    pub fn advance(&self, by: Duration) {
        *self.passed.lock().unwrap() += by;
    }

    /// How much time went by since the test began.
    pub fn passed(&self) -> Duration {
        *self.passed.lock().unwrap()
    }
}

impl Clock for FakeClock {
    fn now(&self) -> Instant {
        self.start + self.passed()
    }

    fn sleep(&self, duration: Duration) {
        self.advance(duration);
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
    Heartbeat { run_id: String, runner_id: String },
    AppendEvents { run_id: String, runner_id: String, events: Vec<RunEvent> },
    Finish { run_id: String, runner_id: String, outcome: FinishInput },
}

/// A refusal the app gives once a run is no longer RUNNING.
pub fn run_is_cancelled() -> ApiError {
    ApiError::Refused { code: "PRECONDITION_FAILED".to_owned(), message: "Run is CANCELLED".to_owned() }
}

pub fn offline() -> ApiError {
    ApiError::Unreachable("offline".to_owned())
}

/// A run API that records every call. Each kind of call answers "fine" unless
/// a test queued other answers for it; those are used up in order.
#[derive(Default)]
pub struct FakeApi {
    queue: Mutex<VecDeque<ClaimedRun>>,
    calls: Mutex<Vec<Call>>,
    heartbeat_answers: Mutex<VecDeque<Result<bool, ApiError>>>,
    append_answers: Mutex<VecDeque<Result<(), ApiError>>>,
    finish_answers: Mutex<VecDeque<Result<(), ApiError>>>,
}

impl FakeApi {
    pub fn with_runs(runs: Vec<ClaimedRun>) -> Self {
        Self { queue: Mutex::new(runs.into()), ..Self::default() }
    }

    pub fn heartbeats_answer(self, answers: Vec<Result<bool, ApiError>>) -> Self {
        Self { heartbeat_answers: Mutex::new(answers.into()), ..self }
    }

    pub fn appends_answer(self, answers: Vec<Result<(), ApiError>>) -> Self {
        Self { append_answers: Mutex::new(answers.into()), ..self }
    }

    pub fn finishes_answer(self, answers: Vec<Result<(), ApiError>>) -> Self {
        Self { finish_answers: Mutex::new(answers.into()), ..self }
    }

    pub fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    pub fn claims(&self) -> usize {
        self.calls().iter().filter(|call| matches!(call, Call::Claim { .. })).count()
    }

    pub fn heartbeats(&self) -> usize {
        self.calls().iter().filter(|call| matches!(call, Call::Heartbeat { .. })).count()
    }

    /// The event batches the runner sent, failed calls included.
    pub fn batches(&self) -> Vec<Vec<RunEvent>> {
        self.calls()
            .into_iter()
            .filter_map(|call| match call {
                Call::AppendEvents { events, .. } => Some(events),
                _ => None,
            })
            .collect()
    }

    pub fn finishes(&self) -> Vec<FinishInput> {
        self.calls()
            .into_iter()
            .filter_map(|call| match call {
                Call::Finish { outcome, .. } => Some(outcome),
                _ => None,
            })
            .collect()
    }
}

impl RunApi for FakeApi {
    fn claim(&self, runner_id: &str) -> Result<Option<ClaimedRun>, ApiError> {
        self.calls.lock().unwrap().push(Call::Claim { runner_id: runner_id.to_owned() });
        Ok(self.queue.lock().unwrap().pop_front())
    }

    fn heartbeat(&self, run_id: &str, runner_id: &str) -> Result<bool, ApiError> {
        self.calls
            .lock()
            .unwrap()
            .push(Call::Heartbeat { run_id: run_id.to_owned(), runner_id: runner_id.to_owned() });
        self.heartbeat_answers.lock().unwrap().pop_front().unwrap_or(Ok(true))
    }

    fn append_events(&self, run_id: &str, runner_id: &str, events: &[RunEvent]) -> Result<(), ApiError> {
        self.calls.lock().unwrap().push(Call::AppendEvents {
            run_id: run_id.to_owned(),
            runner_id: runner_id.to_owned(),
            events: events.to_vec(),
        });
        self.append_answers.lock().unwrap().pop_front().unwrap_or(Ok(()))
    }

    fn finish(&self, run_id: &str, runner_id: &str, outcome: &FinishInput) -> Result<(), ApiError> {
        self.calls.lock().unwrap().push(Call::Finish {
            run_id: run_id.to_owned(),
            runner_id: runner_id.to_owned(),
            outcome: outcome.clone(),
        });
        self.finish_answers.lock().unwrap().pop_front().unwrap_or(Ok(()))
    }
}

/// A `FakeApi` a test keeps a hand on while the runner owns a copy.
pub struct SharedApi(pub Arc<FakeApi>);

impl RunApi for SharedApi {
    fn claim(&self, runner_id: &str) -> Result<Option<ClaimedRun>, ApiError> {
        self.0.claim(runner_id)
    }

    fn heartbeat(&self, run_id: &str, runner_id: &str) -> Result<bool, ApiError> {
        self.0.heartbeat(run_id, runner_id)
    }

    fn append_events(&self, run_id: &str, runner_id: &str, events: &[RunEvent]) -> Result<(), ApiError> {
        self.0.append_events(run_id, runner_id, events)
    }

    fn finish(&self, run_id: &str, runner_id: &str, outcome: &FinishInput) -> Result<(), ApiError> {
        self.0.finish(run_id, runner_id, outcome)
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

/// One step of a scripted session.
#[derive(Debug, Clone)]
pub enum Step {
    Event(AgentEvent),
    /// Nothing happens for this long, as while a slow tool works.
    Quiet(Duration),
}

/// A driver whose sessions replay scripted steps, one script per turn.
pub struct FakeDriver {
    scripts: Mutex<VecDeque<Vec<Step>>>,
    clock: Arc<FakeClock>,
    /// How many sessions the runner stopped before they ended.
    stopped: Arc<Mutex<usize>>,
    /// How many times a session was stopped through its `Stopper`.
    stopped_from_outside: Arc<Mutex<usize>>,
    /// What happens while the next turn starts, once.
    on_next_turn: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    start_error: Option<String>,
    requests: Mutex<Vec<SeenTurn>>,
    state: Mutex<DriverState>,
    detections: Mutex<usize>,
}

impl FakeDriver {
    /// Sessions that say their events one after another, in no time.
    pub fn replaying(scripts: Vec<Vec<AgentEvent>>) -> Self {
        let scripts = scripts.into_iter().map(|events| events.into_iter().map(Step::Event).collect()).collect();
        Self::stepping(FakeClock::new(), scripts)
    }

    /// Sessions that take time: a quiet step moves `clock` on.
    pub fn stepping(clock: Arc<FakeClock>, scripts: Vec<Vec<Step>>) -> Self {
        Self {
            scripts: Mutex::new(scripts.into()),
            clock,
            stopped: Arc::new(Mutex::new(0)),
            stopped_from_outside: Arc::new(Mutex::new(0)),
            on_next_turn: Mutex::new(None),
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

    /// Do this while the next run is worked: the world changes during a run.
    pub fn on_next_turn(&self, act: impl FnOnce() + Send + 'static) {
        *self.on_next_turn.lock().unwrap() = Some(Box::new(act));
    }

    /// How many times a session was stopped through its `Stopper`.
    pub fn stopped_from_outside(&self) -> usize {
        *self.stopped_from_outside.lock().unwrap()
    }

    /// How many times the runner asked for the driver's state.
    pub fn detections(&self) -> usize {
        *self.detections.lock().unwrap()
    }

    pub fn failing_to_start(reason: &str) -> Self {
        Self { start_error: Some(reason.to_owned()), ..Self::replaying(Vec::new()) }
    }

    /// How many sessions the runner stopped before they ended.
    pub fn stopped_sessions(&self) -> usize {
        *self.stopped.lock().unwrap()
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
        let act = self.on_next_turn.lock().unwrap().take();
        if let Some(act) = act {
            act();
        }
        if let Some(reason) = &self.start_error {
            return Err(reason.clone());
        }
        let script = self.scripts.lock().unwrap().pop_front().unwrap_or_default();
        Ok(Box::new(FakeSession {
            steps: script.into(),
            clock: Arc::clone(&self.clock),
            stopped: Arc::clone(&self.stopped),
            stopped_from_outside: Arc::clone(&self.stopped_from_outside),
        }))
    }
}

struct FakeSession {
    steps: VecDeque<Step>,
    clock: Arc<FakeClock>,
    stopped: Arc<Mutex<usize>>,
    stopped_from_outside: Arc<Mutex<usize>>,
}

impl Session for FakeSession {
    fn next(&mut self, wait: Duration) -> Next {
        match self.steps.pop_front() {
            Some(Step::Event(event)) => Next::Event(event),
            Some(Step::Quiet(quiet)) => {
                // One wait passes; the rest of the quiet stays for the next call.
                self.clock.advance(wait.min(quiet));
                if quiet > wait {
                    self.steps.push_front(Step::Quiet(quiet - wait));
                }
                Next::Idle
            }
            None => Next::Closed,
        }
    }

    fn stop(&mut self) {
        *self.stopped.lock().unwrap() += 1;
        self.steps.clear();
    }

    fn stopper(&self) -> Stopper {
        let stopped = Arc::clone(&self.stopped_from_outside);
        Arc::new(move || *stopped.lock().unwrap() += 1)
    }
}
