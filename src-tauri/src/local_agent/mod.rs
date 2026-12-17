//! The local agent: this device works an Assistant's queued Agent runs on the
//! owner's own coding-agent CLI (ADR-0091, CONTEXT.md **Local agent**).
//!
//! The pieces, and the one rule each keeps:
//!
//!   * `driver` is the vendor-neutral face of a CLI; `claude` is the one
//!     driver, and the only file that names a vendor.
//!   * `run_api` is the app's claim API. The app owns run state.
//!   * `keychain` holds the runner key, bound to this shell's own origin. The
//!     page hands the secret in once and never gets it back.
//!   * `runner` works one claimed run; `events` is the transcript it sends.
//!   * `chat` works one turn of a conversation the owner drives; `sessions`
//!     remembers which session of the CLI has each conversation.
//!   * `notify` is the two things the owner is told with a notification.
//!
//! This file is the wiring: the IPC commands the page calls, and the thread
//! that polls for runs while the app is open.
//!
//! The shell never reads, copies or stores the CLI's credential, never
//! installs the CLI and never signs the user in.

mod chat;
mod claude;
mod driver;
mod events;
mod keychain;
mod notify;
mod run_api;
mod runner;
mod sessions;
#[cfg(test)]
mod testing;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{Emitter, Manager, Url};

use chat::{ActiveChats, ChatContext, ChatEvent, ChatPayload, ChatTurn};
use driver::{Driver, DriverState};
use keychain::{KeyStore, OsKeychain, StoredKey};
use notify::{NativeNotifier, Notifier};
use run_api::{ApiError, HttpRunApi, RunApi};
use runner::{ActiveSession, RunContext, SystemClock};
use sessions::ChatSessions;

use crate::wiki::{self, WikiRoot};
use crate::wiki_mcp::WikiServer;

/// How often the runner asks the app for a queued run.
const POLL_INTERVAL: Duration = Duration::from_secs(15);

/// How long the polling thread trusts what the driver last said about itself.
/// Asking costs two short runs of the CLI. Settings always asks afresh.
const DRIVER_STATE_MAX_AGE: Duration = Duration::from_secs(60);

/// How long quitting the app waits for a run in progress to stop its CLI.
const QUIT_WAIT: Duration = Duration::from_secs(3);

/// The app refuses a runner id or a key name longer than this.
const MAX_NAME_CHARS: usize = 100;

/// What Settings shows about this device. The shape is a contract with the
/// web app (`src/lib/localAgent.ts`); change it only with a reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub driver: DriverStatus,
    /// A runner key for this shell's origin is in the keychain.
    pub has_key: bool,
    /// That key's id. Not a secret: the app lists it in Settings. The page
    /// compares it with the Assistant's keys, because the person signed in on
    /// the page need not be the one whose Assistant this device works for.
    pub key_id: Option<String>,
    /// The OS did not let this shell read its key, so `has_key` is false and
    /// runs wait. `local_agent_retry_key` asks the OS again.
    pub key_refused: bool,
    pub device_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverStatus {
    /// `not_installed`, `signed_out` or `ready`.
    pub state: &'static str,
    pub version: Option<String>,
    pub display_name: &'static str,
    pub install_url: &'static str,
    pub sign_in_hint: &'static str,
}

/// The runner key as this process knows it. Read from the keychain once, so a
/// development build does not prompt for keychain access on every poll.
enum KeyState {
    NotLoaded,
    Loaded(Option<StoredKey>),
    /// The keychain did not give the key: the owner refused or closed the
    /// system's question. It stays so until the owner asks for another try, so
    /// the question does not come back on every poll.
    Refused,
}

/// The id of the key this device held, handed back so the page can revoke it.
/// The id is not a secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgottenKey {
    pub key_id: Option<String>,
}

/// Makes the client for one instance URL and runner key.
type ApiFactory = Box<dyn Fn(&str, &str) -> Result<Box<dyn RunApi>, String> + Send + Sync>;

struct Shared {
    driver: Arc<dyn Driver>,
    api_for: ApiFactory,
    notifier: Box<dyn Notifier>,
    /// The owner was told that the driver is not ready. Cleared when it is
    /// ready again, so each breakage is told once.
    told_not_ready: AtomicBool,
    /// The app is quitting: claim nothing more and give up the run in progress.
    quitting: AtomicBool,
    /// The CLI process of the run in progress.
    active: ActiveSession,
    /// The conversation turns in progress, each with a CLI process of its own.
    chats: ActiveChats,
    /// The session of the CLI that has each conversation.
    chat_sessions: ChatSessions,
    /// Where every conversation's session works: one empty directory that
    /// stays, because the CLI finds a session by where it ran.
    chat_dir: PathBuf,
    /// A run is being worked right now.
    working: Mutex<bool>,
    work_done: Condvar,
    /// What the driver last said about itself, and when.
    driver_state: Mutex<Option<(Instant, DriverState)>>,
    keys: Box<dyn KeyStore>,
    key: Mutex<KeyState>,
    /// Set when something changed that the polling thread should act on now.
    wake: Mutex<bool>,
    wake_signal: Condvar,
    device_name: String,
    /// The URL this shell is configured to load. Runs are only ever claimed
    /// from it.
    configured_url: String,
    /// The local wiki, which a run can read.
    wiki: Option<WikiServer>,
    work_root: PathBuf,
}

/// Tauri managed state for the local agent.
pub struct LocalAgent(Arc<Shared>);

impl Shared {
    fn current_key(&self) -> Option<StoredKey> {
        let mut state = self.key.lock().expect("runner key mutex poisoned");
        if let KeyState::NotLoaded = *state {
            *state = self.load_key();
            if let KeyState::Refused = *state {
                self.notifier.notify(&notify::key_refused());
            }
        }
        match &*state {
            KeyState::Loaded(key) => key.clone(),
            KeyState::NotLoaded | KeyState::Refused => None,
        }
    }

    fn load_key(&self) -> KeyState {
        match self.keys.load() {
            Ok(key) => KeyState::Loaded(key),
            Err(e) => {
                eprintln!("[local-agent] {e}");
                KeyState::Refused
            }
        }
    }

    /// Ask the keychain again after it refused. The owner did this in
    /// Settings, so a second refusal shows there and not as a notification.
    fn retry_key(&self) {
        let mut state = self.key.lock().expect("runner key mutex poisoned");
        if let KeyState::Refused = *state {
            *state = self.load_key();
            drop(state);
            self.wake_now();
        }
    }

    fn is_key_refused(&self) -> bool {
        matches!(*self.key.lock().expect("runner key mutex poisoned"), KeyState::Refused)
    }

    fn store_key(&self, key: StoredKey) -> Result<(), String> {
        self.keys.store(&key)?;
        *self.key.lock().expect("runner key mutex poisoned") = KeyState::Loaded(Some(key));
        self.wake_now();
        Ok(())
    }

    /// Take the key off this device. Returns its id, if there was a key.
    fn forget_key(&self) -> Result<Option<String>, String> {
        let key_id = self.current_key().map(|key| key.key_id);
        self.keys.forget()?;
        *self.key.lock().expect("runner key mutex poisoned") = KeyState::Loaded(None);
        Ok(key_id)
    }

    /// Ask the driver now. Settings does this, so the row is never stale.
    fn fresh_driver_state(&self) -> DriverState {
        let state = self.driver.detect();
        *self.driver_state.lock().expect("driver state mutex poisoned") = Some((Instant::now(), state.clone()));
        state
    }

    /// What the driver said last, asked again once that is too old. The
    /// polling thread uses this, so it does not run the CLI on every poll.
    fn recent_driver_state(&self) -> DriverState {
        let known = self.driver_state.lock().expect("driver state mutex poisoned").clone();
        match known {
            Some((at, state)) if at.elapsed() < DRIVER_STATE_MAX_AGE => state,
            _ => self.fresh_driver_state(),
        }
    }

    /// The driver cannot work. Tell the owner why, once.
    fn tell_once_not_ready(&self, state: &DriverState) {
        if self.told_not_ready.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(notice) = notify::driver_not_ready(&self.driver.info(), state) {
            self.notifier.notify(&notice);
        }
    }

    fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    fn set_working(&self, working: bool) {
        *self.working.lock().expect("working mutex poisoned") = working;
        self.work_done.notify_all();
    }

    /// The app is quitting. Stop claiming, stop every CLI process, and wait a
    /// moment for the threads that own them to clean up. Answers whether
    /// nothing was left when this returned.
    ///
    /// The process is stopped from here and not only by the runner thread:
    /// that thread can be waiting on the app's answer for longer than quitting
    /// waits, and the process must not outlive the app.
    fn quit(&self, wait: Duration) -> bool {
        self.quitting.store(true, Ordering::SeqCst);
        self.active.stop();
        self.chats.stop_all();
        self.wake_now();
        let started = Instant::now();
        let guard = self.working.lock().expect("working mutex poisoned");
        let (working, _) =
            self.work_done.wait_timeout_while(guard, wait, |working| *working).expect("working mutex poisoned");
        let runner_is_idle = !*working;
        self.chats.wait_until_none(wait.saturating_sub(started.elapsed())) && runner_is_idle
    }

    /// Start one turn of a conversation on a thread of its own. `Err` is why it
    /// did not start, for the page to show. `page_url` is where the shell's own
    /// webview is, and `emit` takes the turn's events.
    fn start_chat_turn(
        self: &Arc<Self>,
        turn: ChatTurn,
        page_url: &str,
        emit: impl Fn(ChatEvent) + Send + 'static,
        wiki_changed: impl Fn() + Send + 'static,
    ) -> Result<(), String> {
        let Some(key) = self.current_key() else {
            return Err("this device holds no runner key".to_owned());
        };
        // The site can answer on `www` when the shell is configured for the
        // apex. The page is already there; the key still never leaves the site.
        let Some(instance_url) = same_site_origin(&self.configured_url, page_url) else {
            return Err("the page is not on this app's site".to_owned());
        };
        // Not ready a minute ago: the owner may have signed in since.
        let mut state = self.recent_driver_state();
        if !state.is_ready() {
            state = self.fresh_driver_state();
        }
        if let Some(reason) = chat::refusal(&turn, &self.driver.info(), &state) {
            return Err(reason);
        }
        if self.is_quitting() {
            return Err("the desktop app is closing".to_owned());
        }
        if !self.chats.begin(&turn.conversation_id) {
            return Err("the last answer in this conversation is not finished yet".to_owned());
        }
        let conversation_id = turn.conversation_id.clone();
        let shared = Arc::clone(self);
        let started = std::thread::Builder::new().name("local-agent-chat".to_owned()).spawn(move || {
            let context = ChatContext {
                instance_url: &instance_url,
                key_id: &key.key_id,
                runner_key: &key.secret,
                wiki: shared.wiki.as_ref(),
                wiki_changed: &wiki_changed,
                work_root: &shared.work_root,
                clock: &SystemClock,
                quitting: &|| shared.is_quitting(),
                active: &shared.chats,
                sessions: &shared.chat_sessions,
                chat_dir: &shared.chat_dir,
            };
            chat::work_turn(shared.driver.as_ref(), &context, &turn, &|event| {
                // Free again before the page hears of the end, so its next
                // message is never refused for this one.
                if event == ChatEvent::Closed {
                    shared.chats.end(&turn.conversation_id);
                }
                emit(event);
            });
        });
        started.map(|_| ()).map_err(|e| {
            self.chats.end(&conversation_id);
            format!("could not start a thread: {e}")
        })
    }

    fn wake_now(&self) {
        *self.wake.lock().expect("wake mutex poisoned") = true;
        self.wake_signal.notify_all();
    }

    /// Sleep until the next poll is due, or until something wakes the thread.
    fn wait_for_next_poll(&self) {
        let guard = self.wake.lock().expect("wake mutex poisoned");
        let (mut woken, _) = self
            .wake_signal
            .wait_timeout_while(guard, POLL_INTERVAL, |woken| !*woken)
            .expect("wake mutex poisoned");
        *woken = false;
    }

    fn status(&self) -> Status {
        let info = self.driver.info();
        let (state, version) = match self.fresh_driver_state() {
            DriverState::NotInstalled => ("not_installed", None),
            DriverState::SignedOut => ("signed_out", None),
            DriverState::Ready { version } => ("ready", version),
        };
        let key_id = self.current_key().map(|key| key.key_id);
        Status {
            driver: DriverStatus {
                state,
                version,
                display_name: info.display_name,
                install_url: info.install_url,
                sign_in_hint: info.sign_in_hint,
            },
            has_key: key_id.is_some(),
            key_id,
            key_refused: self.is_key_refused(),
            device_name: self.device_name.clone(),
        }
    }
}

/// What Settings needs to know: the driver's state, whether this device holds
/// a runner key, and the device's name.
#[tauri::command(async)]
pub fn local_agent_status(agent: tauri::State<'_, LocalAgent>) -> Status {
    agent.0.status()
}

/// Keep a runner key the page just created. The key goes to the OS keychain,
/// under this shell's own origin; the page names no origin and never gets the
/// secret back.
#[tauri::command(async)]
pub fn local_agent_store_key(
    agent: tauri::State<'_, LocalAgent>,
    key_id: String,
    secret: String,
) -> Result<(), String> {
    let key_id = key_id.trim().to_owned();
    let secret = secret.trim().to_owned();
    if key_id.is_empty() || secret.is_empty() {
        return Err("a runner key needs an id and a secret".to_owned());
    }
    agent.0.store_key(StoredKey { key_id, secret })
}

/// "Try again" after the OS refused this shell its key. The OS asks the owner
/// again, and this returns once they answered. The page reads the status next.
#[tauri::command(async)]
pub fn local_agent_retry_key(agent: tauri::State<'_, LocalAgent>) {
    agent.0.retry_key();
}

/// "Stop running on this Mac": take the runner key off this device. The page
/// then revokes the key by the id this returns. The secret is never returned.
#[tauri::command(async)]
pub fn local_agent_forget_key(agent: tauri::State<'_, LocalAgent>) -> Result<ForgottenKey, String> {
    agent.0.forget_key().map(|key_id| ForgottenKey { key_id })
}

/// One turn of a conversation the owner drives. Returns once the turn started;
/// what it does comes back as `chat::CHAT_EVENT` events with the turn's id.
#[tauri::command(async)]
pub fn local_agent_chat_turn(
    window: tauri::WebviewWindow,
    agent: tauri::State<'_, LocalAgent>,
    turn: ChatTurn,
) -> Result<(), String> {
    let page_url = window.url().map_err(|e| e.to_string())?;
    let app = window.app_handle().clone();
    let turn_id = turn.turn_id.clone();
    let wiki_app = app.clone();
    let emit = move |event| {
        if let Err(e) = app.emit(chat::CHAT_EVENT, ChatPayload { turn_id: turn_id.clone(), event }) {
            eprintln!("[local-agent] could not tell the page about a turn: {e}");
        }
    };
    agent.0.start_chat_turn(turn, page_url.as_str(), emit, move || wiki::notify(&wiki_app, "commit", None))
}

/// Whether a session of the CLI on this device has this conversation. The page
/// asks, because a conversation goes on only on the device that has it, and the
/// runner key changes when the owner sets this device up again.
#[tauri::command]
pub fn local_agent_holds_conversation(agent: tauri::State<'_, LocalAgent>, conversation_id: String) -> bool {
    agent.0.chat_sessions.session_of(&conversation_id).is_some()
}

/// Start the local agent: register its state and start polling for runs.
/// Called once, from the app's setup, after the wiki root is settled.
pub fn start(app: &tauri::AppHandle) {
    let configured_url = crate::app_base_url().to_owned();
    let work_root = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("im.exponential.beta"))
        .join("local-agent");
    runner::clear_leftover_runs(&work_root);
    // Not in the cache directory: macOS may clear that, and the conversations
    // would lose their sessions.
    let data_dir = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("im.exponential.beta"))
        .join("local-agent");
    // The CLI starts this same binary again to serve the wiki.
    let wiki = match std::env::current_exe() {
        Ok(binary) => Some(WikiServer { binary, root: wiki::current_root(&app.state::<WikiRoot>()) }),
        Err(e) => {
            eprintln!("[local-agent] runs cannot read the wiki: {e}");
            None
        }
    };
    let shared = Arc::new(Shared {
        driver: Arc::new(claude::ClaudeCode::default()),
        api_for: Box::new(|url, secret| {
            HttpRunApi::new(url, secret).map(|api| Box::new(api) as Box<dyn RunApi>)
        }),
        notifier: Box::new(NativeNotifier(app.clone())),
        told_not_ready: AtomicBool::new(false),
        quitting: AtomicBool::new(false),
        active: ActiveSession::default(),
        chats: ActiveChats::default(),
        chat_sessions: ChatSessions::open(data_dir.join("chat-sessions.json")),
        chat_dir: data_dir.join("chat"),
        working: Mutex::new(false),
        work_done: Condvar::new(),
        driver_state: Mutex::new(None),
        keys: Box::new(OsKeychain::for_origin(&origin_of(&configured_url))),
        key: Mutex::new(KeyState::NotLoaded),
        wake: Mutex::new(false),
        wake_signal: Condvar::new(),
        device_name: device_name(),
        configured_url,
        wiki,
        work_root,
    });
    app.manage(LocalAgent(Arc::clone(&shared)));
    std::thread::Builder::new()
        .name("local-agent-runner".to_owned())
        .spawn(move || poll_forever(&shared))
        .expect("the runner thread must start");
}

/// The app is quitting. Called once, from the app's exit event.
pub fn shutdown(app: &tauri::AppHandle) {
    if let Some(agent) = app.try_state::<LocalAgent>() {
        if !agent.0.quit(QUIT_WAIT) {
            eprintln!("[local-agent] a run was still stopping when the app quit");
        }
    }
}

/// While the app is open: claim and work runs, one at a time.
fn poll_forever(shared: &Shared) {
    // The origin that answers. It starts as the configured URL and follows
    // one same-site redirect (the apex domain redirects to `www`).
    let mut instance_url = shared.configured_url.clone();
    while !shared.is_quitting() {
        poll_once(shared, &mut instance_url);
        shared.wait_for_next_poll();
    }
}

/// One poll: work every queued run, one after another, while this device can.
///
/// A run can take an hour. In that time the owner can take the key off this
/// device or sign out of the CLI, so both are asked again before every claim:
/// a run this device cannot work should wait in the queue, where the owner can
/// send it elsewhere, and not be claimed and failed.
fn poll_once(shared: &Shared, instance_url: &mut String) {
    let mut worked_a_run = false;
    while !shared.is_quitting() {
        // A device that was never set up says and does nothing.
        let Some(key) = shared.current_key() else { return };
        let state = if worked_a_run { shared.fresh_driver_state() } else { shared.recent_driver_state() };
        if !state.is_ready() {
            shared.tell_once_not_ready(&state);
            return;
        }
        shared.told_not_ready.store(false, Ordering::SeqCst);

        shared.set_working(true);
        let claimed = claim_and_work(shared, &key, instance_url);
        shared.set_working(false);
        match claimed {
            Claimed::ARun => worked_a_run = true,
            Claimed::AnotherOrigin => {}
            Claimed::Nothing => return,
        }
    }
}

/// What one claim led to.
enum Claimed {
    /// One run, and it is over. There can be more in the queue.
    ARun,
    /// The app answers on another origin of the same site. Claim again there.
    AnotherOrigin,
    /// Nothing is queued, or the app did not answer. Wait for the next poll.
    Nothing,
}

fn claim_and_work(shared: &Shared, key: &StoredKey, instance_url: &mut String) -> Claimed {
    let api = match (shared.api_for)(instance_url, &key.secret) {
        Ok(api) => api,
        Err(e) => {
            eprintln!("[local-agent] could not make an HTTP client: {e}");
            return Claimed::Nothing;
        }
    };
    let context = RunContext {
        runner_id: &shared.device_name,
        instance_url,
        runner_key: &key.secret,
        wiki: shared.wiki.as_ref(),
        work_root: &shared.work_root,
        clock: &SystemClock,
        notifier: shared.notifier.as_ref(),
        quitting: &|| shared.is_quitting(),
        active: &shared.active,
    };
    match runner::work_next_run(api.as_ref(), shared.driver.as_ref(), &context) {
        Ok(Some(outcome)) => {
            eprintln!("[local-agent] run {} ended {:?}", outcome.run_id, outcome.end);
            Claimed::ARun
        }
        Ok(None) => Claimed::Nothing,
        Err(ApiError::Moved { location }) => match same_site_origin(&shared.configured_url, &location) {
            Some(origin) if origin != *instance_url => {
                *instance_url = origin;
                Claimed::AnotherOrigin
            }
            _ => {
                eprintln!("[local-agent] the app redirected to another site; not following");
                Claimed::Nothing
            }
        },
        Err(e) => {
            eprintln!("[local-agent] {e}");
            Claimed::Nothing
        }
    }
}

/// The origin of `location`, if it is the configured site give or take a
/// `www`. A redirect anywhere else is never followed: the runner key belongs
/// to one origin.
fn same_site_origin(configured: &str, location: &str) -> Option<String> {
    let configured: Url = configured.parse().ok()?;
    let landed: Url = configured.join(location).ok()?;
    crate::same_site(&landed, &configured).then(|| landed.origin().ascii_serialization())
}

/// The origin a key is bound to: scheme, host and port of the configured URL.
fn origin_of(url: &str) -> String {
    url.parse::<Url>()
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_else(|_| url.to_owned())
}

/// This device's name, as its owner set it. It names the runner key and the
/// runner, so the owner can tell their devices apart.
fn device_name() -> String {
    let from = |program: &str, args: &[&str]| {
        std::process::Command::new(program)
            .args(args)
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
            .filter(|name| !name.is_empty())
    };
    let name = from("scutil", &["--get", "ComputerName"])
        .or_else(|| from("hostname", &[]))
        .unwrap_or_else(|| "This device".to_owned());
    name.chars().take(MAX_NAME_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use keychain::{MemoryKeyStore, RefusableKeyStore};
    use testing::{claimed_run, FakeApi, FakeDriver, FakeNotifier, SharedApi, TestRoot};

    fn shared(keys: MemoryKeyStore) -> Shared {
        shared_with(Arc::new(FakeDriver::replaying(Vec::new())), keys)
    }

    fn shared_with(driver: Arc<FakeDriver>, keys: MemoryKeyStore) -> Shared {
        wired(driver, keys, Arc::new(FakeApi::default()), Arc::new(FakeNotifier::default()))
    }

    fn wired(driver: Arc<FakeDriver>, keys: MemoryKeyStore, api: Arc<FakeApi>, notifier: Arc<FakeNotifier>) -> Shared {
        Shared {
            driver,
            api_for: Box::new(move |_url, _secret| Ok(Box::new(SharedApi(Arc::clone(&api))) as Box<dyn RunApi>)),
            notifier: Box::new(notifier),
            told_not_ready: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            active: ActiveSession::default(),
            chats: ActiveChats::default(),
            chat_sessions: ChatSessions::open(std::env::temp_dir().join("no-such-directory/chat-sessions.json")),
            chat_dir: std::env::temp_dir().join("chat"),
            working: Mutex::new(false),
            work_done: Condvar::new(),
            driver_state: Mutex::new(None),
            keys: Box::new(keys),
            key: Mutex::new(KeyState::NotLoaded),
            wake: Mutex::new(false),
            wake_signal: Condvar::new(),
            device_name: "Test Mac".to_owned(),
            configured_url: "https://exponential.im".to_owned(),
            wiki: None,
            work_root: std::env::temp_dir(),
        }
    }

    #[test]
    fn status_has_the_shape_settings_reads() {
        let status = shared(MemoryKeyStore::default()).status();
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({
                "driver": {
                    "state": "ready",
                    "version": "1.0.0",
                    "displayName": "Fake CLI",
                    "installUrl": "https://example.test/install",
                    "signInHint": "Run `fake` in Terminal.",
                },
                "hasKey": false,
                "keyId": null,
                "keyRefused": false,
                "deviceName": "Test Mac",
            })
        );
    }

    #[test]
    fn status_says_why_the_driver_is_not_ready() {
        let driver = Arc::new(FakeDriver::replaying(Vec::new()));
        let shared = shared_with(Arc::clone(&driver), MemoryKeyStore::default());
        let state_of = |shared: &Shared| {
            let status = shared.status();
            (status.driver.state, status.driver.version)
        };

        driver.set_state(DriverState::NotInstalled);
        assert_eq!(state_of(&shared), ("not_installed", None));
        driver.set_state(DriverState::SignedOut);
        assert_eq!(state_of(&shared), ("signed_out", None));
        // Settings always asks afresh: the row changes as soon as the CLI does.
        driver.set_state(DriverState::Ready { version: Some("2.0.0".to_owned()) });
        assert_eq!(state_of(&shared), ("ready", Some("2.0.0".to_owned())));
    }

    #[test]
    fn the_polling_thread_does_not_ask_the_driver_on_every_poll() {
        let driver = Arc::new(FakeDriver::replaying(Vec::new()));
        let shared = shared_with(Arc::clone(&driver), MemoryKeyStore::default());

        assert!(shared.recent_driver_state().is_ready());
        assert!(shared.recent_driver_state().is_ready());
        assert_eq!(driver.detections(), 1);

        // What Settings learns, the polling thread uses at once.
        driver.set_state(DriverState::SignedOut);
        shared.status();
        assert!(!shared.recent_driver_state().is_ready());
        assert_eq!(driver.detections(), 2);
    }

    /// A device that holds a runner key, with a hand on everything it talks to.
    struct Rig {
        shared: Shared,
        driver: Arc<FakeDriver>,
        api: Arc<FakeApi>,
        notifier: Arc<FakeNotifier>,
        _root: TestRoot,
    }

    impl Rig {
        fn new(name: &str, runs: usize, sessions: Vec<Vec<driver::AgentEvent>>) -> Self {
            let root = TestRoot::new(name);
            let driver = Arc::new(FakeDriver::replaying(sessions));
            let api = Arc::new(FakeApi::with_runs((0..runs).map(|n| claimed_run(&format!("run_{n}"))).collect()));
            let notifier = Arc::new(FakeNotifier::default());
            let mut shared =
                wired(Arc::clone(&driver), MemoryKeyStore::default(), Arc::clone(&api), Arc::clone(&notifier));
            shared.work_root = root.path().to_owned();
            shared.chat_sessions = ChatSessions::open(root.path().join("data/chat-sessions.json"));
            shared.chat_dir = root.path().join("data/chat");
            shared
                .store_key(StoredKey { key_id: "key_1".to_owned(), secret: "exp_agent_test".to_owned() })
                .unwrap();
            Self { shared, driver, api, notifier, _root: root }
        }

        /// One poll, with the driver asked afresh as after a minute.
        fn poll(&self) {
            *self.shared.driver_state.lock().unwrap() = None;
            poll_once(&self.shared, &mut self.shared.configured_url.clone());
        }
    }

    fn said(line: &str) -> Vec<driver::AgentEvent> {
        vec![driver::AgentEvent::Text(line.to_owned())]
    }

    #[test]
    fn a_poll_works_every_queued_run_and_tells_the_owner_of_each() {
        let rig = Rig::new("poll", 2, vec![said("One."), said("Two.")]);

        rig.poll();

        assert_eq!(rig.api.finishes().len(), 2);
        // Two runs, then one more claim that finds the queue empty.
        assert_eq!(rig.api.claims(), 3);
        assert_eq!(rig.notifier.sent().len(), 2);
        assert!(!*rig.shared.working.lock().unwrap());
    }

    #[test]
    fn a_driver_that_is_not_ready_stops_the_claim_calls_and_says_why_once() {
        let rig = Rig::new("not-ready", 1, vec![said("Done.")]);
        rig.driver.set_state(DriverState::SignedOut);

        rig.poll();
        rig.poll();
        rig.poll();

        assert_eq!(rig.api.claims(), 0, "a run this device cannot work stays in the queue");
        let sent = rig.notifier.sent();
        assert_eq!(sent.len(), 1, "told once, not on every poll");
        assert_eq!(sent[0].title, "Your Assistant cannot work on this Mac");
        assert_eq!(sent[0].body, "Fake CLI is signed out. Run fake in Terminal.");

        // The owner signs in again: the queued run is worked.
        rig.driver.set_state(DriverState::Ready { version: None });
        rig.poll();
        assert_eq!(rig.api.finishes().len(), 1);

        // A later breakage is a new thing to tell.
        rig.driver.set_state(DriverState::NotInstalled);
        rig.poll();
        rig.poll();
        let sent = rig.notifier.sent();
        assert_eq!(sent.len(), 3, "the pickup, and one notice for each breakage");
        assert_eq!(sent[2].body, "Fake CLI is not installed. Assigned work waits until it is.");
    }

    #[test]
    fn a_driver_that_breaks_during_a_run_leaves_the_next_run_in_the_queue() {
        let rig = Rig::new("breaks", 2, vec![said("One."), said("Two.")]);
        // The owner signs out of the CLI while the first run is worked.
        let driver = Arc::clone(&rig.driver);
        rig.driver.on_next_turn(move || driver.set_state(DriverState::SignedOut));

        rig.poll();

        assert_eq!(rig.api.claims(), 1, "the second run was never claimed");
        assert_eq!(rig.api.finishes().len(), 1);
        let titles: Vec<String> = rig.notifier.sent().into_iter().map(|notice| notice.title).collect();
        assert_eq!(titles.len(), 2, "the pickup, then why the rest waits: {titles:?}");
        assert_eq!(titles[1], "Your Assistant cannot work on this Mac");

        // Signed in again: the second run is worked.
        rig.driver.set_state(DriverState::Ready { version: None });
        rig.poll();
        assert_eq!(rig.api.finishes().len(), 2);
    }

    #[test]
    fn a_key_taken_off_the_device_during_a_run_stops_the_claims() {
        let Rig { shared, driver, api, _root, .. } = Rig::new("key-gone", 2, vec![said("One."), said("Two.")]);
        let shared = Arc::new(shared);
        // "Stop running on this Mac", pressed while the first run is worked.
        // The app could not be reached to revoke the key, so it still works.
        let device = Arc::clone(&shared);
        driver.on_next_turn(move || {
            device.forget_key().unwrap();
        });

        poll_once(&shared, &mut shared.configured_url.clone());

        assert_eq!(api.claims(), 1, "this device said it stopped, so it claims nothing more");
        assert_eq!(api.finishes().len(), 1, "the run in progress is still reported");
    }

    #[test]
    fn quitting_stops_the_cli_itself_and_does_not_leave_it_to_the_runner_thread() {
        let rig = Rig::new("quit-kill", 0, Vec::new());
        let stops = Arc::new(Mutex::new(0));
        let counter = Arc::clone(&stops);
        // A run is in progress, and its thread is waiting on the app's answer.
        rig.shared.set_working(true);
        let held = rig.shared.active.hold(Arc::new(move || *counter.lock().unwrap() += 1));

        assert!(!rig.shared.quit(Duration::from_millis(10)));

        assert_eq!(*stops.lock().unwrap(), 1);
        drop(held);
    }

    fn chat_turn(conversation_id: &str) -> ChatTurn {
        serde_json::from_value(serde_json::json!({
            "turnId": "turn_1", "conversationId": conversation_id, "message": "Hi",
        }))
        .unwrap()
    }

    /// Start a turn on the page's site. The events arrive on the receiver.
    fn start_turn(shared: &Arc<Shared>, page_url: &str) -> Result<std::sync::mpsc::Receiver<ChatEvent>, String> {
        let (sender, events) = std::sync::mpsc::channel();
        shared.start_chat_turn(chat_turn("conv_1"), page_url, move |event| drop(sender.send(event)), || {})?;
        Ok(events)
    }

    const PAGE: &str = "https://www.exponential.im/home";

    #[test]
    fn a_turn_runs_on_the_site_the_page_is_on_and_frees_its_conversation() {
        let Rig { shared, driver, _root, .. } = Rig::new("chat", 0, vec![said("Hello."), said("Again.")]);
        let shared = Arc::new(shared);

        let events: Vec<ChatEvent> = start_turn(&shared, PAGE).unwrap().iter().collect();
        assert_eq!(events, [ChatEvent::Text { text: "Hello.".to_owned() }, ChatEvent::Closed]);
        let request = driver.requests().remove(0).request;
        assert!(format!("{:?}", request.mcp_servers).contains("https://www.exponential.im/api/mcp"));

        assert!(start_turn(&shared, PAGE).unwrap().iter().any(|event| event == ChatEvent::Closed));
    }

    #[test]
    fn a_turn_that_cannot_start_says_why_and_starts_nothing() {
        let Rig { shared, driver, _root, .. } = Rig::new("chat-no", 0, Vec::new());
        let shared = Arc::new(shared);

        // The runner key goes to this site only, whatever the webview shows.
        assert!(start_turn(&shared, "https://evil.test/").unwrap_err().contains("not on this app's site"));

        assert!(shared.chats.begin("conv_1"));
        assert!(start_turn(&shared, PAGE).unwrap_err().contains("not finished yet"));
        shared.chats.end("conv_1");

        driver.set_state(DriverState::SignedOut);
        *shared.driver_state.lock().unwrap() = None;
        assert!(start_turn(&shared, PAGE).unwrap_err().contains("signed out"));

        shared.forget_key().unwrap();
        assert!(start_turn(&shared, PAGE).unwrap_err().contains("no runner key"));
        assert!(driver.requests().is_empty());
    }

    #[test]
    fn a_device_without_a_runner_key_claims_nothing_and_says_nothing() {
        let rig = Rig::new("no-key", 1, vec![said("Done.")]);
        rig.shared.forget_key().unwrap();
        rig.driver.set_state(DriverState::NotInstalled);

        rig.poll();

        assert_eq!(rig.api.claims(), 0);
        assert!(rig.notifier.sent().is_empty(), "this device was never asked to work runs");
        assert_eq!(rig.driver.detections(), 0);
    }

    #[test]
    fn once_the_app_is_quitting_nothing_more_is_claimed() {
        let rig = Rig::new("quitting", 1, vec![said("Done.")]);

        assert!(rig.shared.quit(Duration::from_millis(10)), "no run was in progress");
        rig.poll();

        assert_eq!(rig.api.claims(), 0);
    }

    #[test]
    fn quitting_waits_for_the_run_in_progress_to_stop() {
        let rig = Rig::new("quit-wait", 0, Vec::new());
        let shared = Arc::new(rig.shared);
        shared.set_working(true);

        // Still working after the wait: the app quits anyway.
        assert!(!shared.quit(Duration::from_millis(10)));

        // The runner thread reports that the run stopped: the wait ends.
        let runner = Arc::clone(&shared);
        let stopper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            runner.set_working(false);
        });
        assert!(shared.quit(Duration::from_secs(5)));
        stopper.join().unwrap();
    }

    #[test]
    fn forgetting_the_key_removes_it_and_returns_only_its_id() {
        let shared = shared(MemoryKeyStore::default());
        shared
            .store_key(StoredKey { key_id: "key_1".to_owned(), secret: "exp_agent_secret".to_owned() })
            .unwrap();

        assert_eq!(shared.forget_key(), Ok(Some("key_1".to_owned())));

        assert!(!shared.status().has_key);
        assert_eq!(shared.keys.load(), Ok(None));
        let forgotten = serde_json::to_string(&ForgottenKey { key_id: Some("key_1".to_owned()) }).unwrap();
        assert_eq!(forgotten, r#"{"keyId":"key_1"}"#);
        // Nothing to forget is not an error.
        assert_eq!(shared.forget_key(), Ok(None));
    }

    #[test]
    fn a_stored_key_is_kept_and_reported_without_its_secret() {
        let shared = shared(MemoryKeyStore::default());
        shared
            .store_key(StoredKey { key_id: "key_1".to_owned(), secret: "exp_agent_secret".to_owned() })
            .unwrap();

        let status = shared.status();
        assert!(status.has_key);
        assert_eq!(status.key_id.as_deref(), Some("key_1"));
        assert!(!serde_json::to_string(&status).unwrap().contains("exp_agent_secret"));
        assert_eq!(shared.keys.load().unwrap().unwrap().key_id, "key_1");
        // Storing wakes the polling thread, so the first claim does not wait.
        assert!(*shared.wake.lock().unwrap());
    }

    #[test]
    fn a_key_already_in_the_keychain_is_found_at_startup() {
        let keys = MemoryKeyStore::default();
        keys.store(&StoredKey { key_id: "key_1".to_owned(), secret: "s".to_owned() }).unwrap();
        assert!(shared(keys).status().has_key);
    }

    /// A device that was set up, whose owner refuses the keychain question.
    fn refused_rig(name: &str) -> (Rig, RefusableKeyStore) {
        let mut rig = Rig::new(name, 1, vec![said("Done.")]);
        let keys = RefusableKeyStore::default();
        keys.store(&StoredKey { key_id: "key_1".to_owned(), secret: "exp_agent_test".to_owned() }).unwrap();
        keys.refuse(true);
        rig.shared.keys = Box::new(keys.clone());
        rig.shared.key = Mutex::new(KeyState::NotLoaded);
        (rig, keys)
    }

    #[test]
    fn a_refused_key_is_told_once_and_asked_for_once() {
        let (rig, keys) = refused_rig("refused");

        rig.poll();
        rig.poll();
        let status = rig.shared.status();

        assert!(status.key_refused);
        assert!(!status.has_key);
        assert_eq!(keys.loads(), 1, "the system's question does not come back on every poll");
        assert_eq!(rig.api.claims(), 0, "the run stays in the queue");
        let sent = rig.notifier.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].title, "Your Assistant cannot work on this Mac");
    }

    #[test]
    fn trying_again_works_the_queued_run_once_the_owner_allows_it() {
        let (rig, keys) = refused_rig("retried");
        rig.poll();

        // Refused a second time: still refused, and Settings says it.
        rig.shared.retry_key();
        assert!(rig.shared.status().key_refused);
        assert_eq!(rig.notifier.sent().len(), 1);

        keys.refuse(false);
        *rig.shared.wake.lock().unwrap() = false;
        rig.shared.retry_key();

        let status = rig.shared.status();
        assert!(status.has_key);
        assert!(!status.key_refused);
        assert!(*rig.shared.wake.lock().unwrap(), "the first claim does not wait for the next poll");
        rig.poll();
        assert_eq!(rig.api.finishes().len(), 1);
    }

    #[test]
    fn trying_again_does_not_ask_for_a_key_this_device_already_has() {
        let (rig, keys) = refused_rig("no-retry");
        keys.refuse(false);
        assert!(rig.shared.status().has_key);

        rig.shared.retry_key();

        assert_eq!(keys.loads(), 1);
    }

    /// The whole path against a real app and the real CLI, for the manual
    /// smoke before a release. It works every run queued for the key's
    /// Assistant, on the plan the CLI is signed in to.
    ///
    /// ```bash
    /// LOCAL_AGENT_SMOKE_URL=http://localhost:3000 \
    /// LOCAL_AGENT_SMOKE_KEY_FILE=/path/to/runner-key.txt \
    ///   cargo test live_smoke -- --ignored --nocapture
    /// ```
    ///
    /// Add `LOCAL_AGENT_SMOKE_WIKI=/path/to/wiki` to let the runs read that
    /// wiki. The shell binary must be built first (`cargo build`).
    #[test]
    #[ignore = "needs a running app, a runner key in a file and a signed-in CLI"]
    fn live_smoke_works_the_queued_runs() {
        let (url, secret) = smoke_app();
        let root = testing::TestRoot::new("live-smoke");
        let driver = claude::ClaudeCode::default();
        assert!(driver.detect().is_ready(), "the CLI is not ready: {:?}", driver.detect());
        let api = HttpRunApi::new(&url, secret.trim()).unwrap();
        let wiki = smoke_wiki();
        let context = RunContext {
            runner_id: "live-smoke",
            instance_url: url.trim_end_matches('/'),
            runner_key: secret.trim(),
            wiki: wiki.as_ref(),
            work_root: root.path(),
            clock: &SystemClock,
            notifier: &testing::FakeNotifier::default(),
            quitting: &|| false,
            active: &ActiveSession::default(),
        };
        let mut worked = 0;
        while let Some(outcome) = runner::work_next_run(&api, &driver, &context).expect("the app must answer") {
            println!("run {} for \"{}\" ended {:?}", outcome.run_id, outcome.action_name, outcome.end);
            worked += 1;
        }
        println!("worked {worked} run(s)");
        assert!(std::fs::read_dir(root.path()).unwrap().next().is_none(), "a run directory was left behind");
    }

    /// The app to talk to, and a runner key of it.
    fn smoke_app() -> (String, String) {
        let url = std::env::var("LOCAL_AGENT_SMOKE_URL").expect("set LOCAL_AGENT_SMOKE_URL");
        let key_file = std::env::var("LOCAL_AGENT_SMOKE_KEY_FILE").expect("set LOCAL_AGENT_SMOKE_KEY_FILE");
        (url, std::fs::read_to_string(key_file).expect("the key file must be readable"))
    }

    fn smoke_wiki() -> Option<WikiServer> {
        let root = std::env::var_os("LOCAL_AGENT_SMOKE_WIKI")?;
        // The test binary is in `target/debug/deps`, the shell one level up.
        let test_binary = std::env::current_exe().unwrap();
        let binary = test_binary.parent().unwrap().parent().unwrap().join("exponential-beta");
        assert!(binary.is_file(), "build the shell first: cargo build");
        Some(WikiServer { binary, root: root.into() })
    }

    /// A conversation against a real app and the real CLI, with the variables
    /// of `live_smoke`. It writes a page: name a scratch wiki.
    #[test]
    #[ignore = "needs a running app, a runner key in a file, a scratch wiki and a signed-in CLI"]
    fn live_conversation_reads_the_app_remembers_and_writes_to_the_wiki() {
        let (url, secret) = smoke_app();
        let wiki = smoke_wiki().expect("set LOCAL_AGENT_SMOKE_WIKI to a scratch wiki");
        wiki::init_at(&wiki.root).unwrap();
        wiki::commit_turn(&wiki.root, "Before the test").unwrap();
        let commits = || wiki::recent_changes(&wiki.root, 100).unwrap();
        let before = commits().len();
        let root = testing::TestRoot::new("live-conversation");
        let sessions = ChatSessions::open(root.path().join("sessions.json"));
        let context = ChatContext {
            instance_url: url.trim_end_matches('/'),
            key_id: "live",
            runner_key: secret.trim(),
            wiki: Some(&wiki),
            wiki_changed: &|| println!("  (the wiki changed)"),
            work_root: &root.path().join("work"),
            sessions: &sessions,
            chat_dir: &root.path().join("chat"),
            clock: &SystemClock,
            quitting: &|| false,
            active: &ActiveChats::default(),
        };
        let driver = claude::ClaudeCode::default();
        let say = |talking_to: chat::TalkingTo, message: &str| -> String {
            println!("> {message}");
            let answer = Mutex::new(String::new());
            let turn = ChatTurn {
                talking_to,
                message: message.to_owned(),
                system_prompt: "You are Pip. Answer in one sentence.".to_owned(),
                ..chat_turn("live_conversation")
            };
            chat::work_turn(&driver, &context, &turn, &|event| {
                println!("  {event:?}");
                match event {
                    ChatEvent::Text { text } => answer.lock().unwrap().push_str(&text),
                    ChatEvent::Error { message } => panic!("the turn failed: {message}"),
                    _ => {}
                }
            });
            answer.into_inner().unwrap()
        };

        use chat::TalkingTo::{Assistant, Wiki};
        say(Assistant, "List my workspaces with your tools. Also keep this word in mind: heliotrope.");
        assert!(say(Assistant, "Which word did I ask you to keep in mind?").to_lowercase().contains("heliotrope"));
        assert_eq!(commits().len(), before, "nothing was written yet");

        say(Assistant, "Save to my wiki that Ada Lovelace prefers trains to planes.");
        assert_eq!(commits().len(), before + 1);
        assert!(say(Wiki, "How does Ada Lovelace like to travel?").to_lowercase().contains("train"));
        assert_eq!(commits().len(), before + 1, "a question writes nothing");
        println!("{:#?}", commits()[0]);
    }

    #[test]
    fn a_key_is_bound_to_the_origin_not_the_full_url() {
        assert_eq!(origin_of("http://localhost:3000"), "http://localhost:3000");
        assert_eq!(origin_of("https://exponential.im/some/path"), "https://exponential.im");
    }

    #[test]
    fn only_a_same_site_redirect_is_followed() {
        let configured = "https://exponential.im";
        assert_eq!(
            same_site_origin(configured, "https://www.exponential.im/api/trpc/agentRun.claim"),
            Some("https://www.exponential.im".to_owned())
        );
        assert_eq!(same_site_origin(configured, "https://evil.test/api/trpc/agentRun.claim"), None);
        assert_eq!(same_site_origin(configured, "http://www.exponential.im/"), None);
    }
}
