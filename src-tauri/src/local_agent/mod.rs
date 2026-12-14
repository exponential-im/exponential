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
//!
//! This file is the wiring: the IPC commands Settings calls, and the thread
//! that polls for runs while the app is open.
//!
//! The shell never reads, copies or stores the CLI's credential, never
//! installs the CLI and never signs the user in.

mod claude;
mod driver;
mod events;
mod keychain;
mod run_api;
mod runner;
#[cfg(test)]
mod testing;

use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{Manager, Url};

use driver::{Driver, DriverState};
use keychain::{KeyStore, OsKeychain, StoredKey};
use run_api::{ApiError, HttpRunApi};
use runner::{RunContext, SystemClock};

/// How often the runner asks the app for a queued run.
const POLL_INTERVAL: Duration = Duration::from_secs(15);

/// How long the polling thread trusts what the driver last said about itself.
/// Asking costs two short runs of the CLI. Settings always asks afresh.
const DRIVER_STATE_MAX_AGE: Duration = Duration::from_secs(60);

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
}

/// The id of the key this device held, handed back so the page can revoke it.
/// The id is not a secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgottenKey {
    pub key_id: Option<String>,
}

struct Shared {
    driver: Arc<dyn Driver>,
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
    work_root: PathBuf,
}

/// Tauri managed state for the local agent.
pub struct LocalAgent(Arc<Shared>);

impl Shared {
    fn current_key(&self) -> Option<StoredKey> {
        let mut state = self.key.lock().expect("runner key mutex poisoned");
        if let KeyState::NotLoaded = *state {
            let loaded = self.keys.load().unwrap_or_else(|e| {
                eprintln!("[local-agent] {e}");
                None
            });
            *state = KeyState::Loaded(loaded);
        }
        match &*state {
            KeyState::Loaded(key) => key.clone(),
            KeyState::NotLoaded => None,
        }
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
        Status {
            driver: DriverStatus {
                state,
                version,
                display_name: info.display_name,
                install_url: info.install_url,
                sign_in_hint: info.sign_in_hint,
            },
            has_key: self.current_key().is_some(),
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

/// "Stop running on this Mac": take the runner key off this device. The page
/// then revokes the key by the id this returns. The secret is never returned.
#[tauri::command(async)]
pub fn local_agent_forget_key(agent: tauri::State<'_, LocalAgent>) -> Result<ForgottenKey, String> {
    agent.0.forget_key().map(|key_id| ForgottenKey { key_id })
}

/// Start the local agent: register its state and start polling for runs.
/// Called once, from the app's setup.
pub fn start(app: &tauri::AppHandle) {
    let configured_url = crate::app_base_url().to_owned();
    let work_root = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("im.exponential.beta"))
        .join("local-agent");
    runner::clear_leftover_runs(&work_root);
    let shared = Arc::new(Shared {
        driver: Arc::new(claude::ClaudeCode::default()),
        driver_state: Mutex::new(None),
        keys: Box::new(OsKeychain::for_origin(&origin_of(&configured_url))),
        key: Mutex::new(KeyState::NotLoaded),
        wake: Mutex::new(false),
        wake_signal: Condvar::new(),
        device_name: device_name(),
        configured_url,
        work_root,
    });
    app.manage(LocalAgent(Arc::clone(&shared)));
    std::thread::Builder::new()
        .name("local-agent-runner".to_owned())
        .spawn(move || poll_forever(&shared))
        .expect("the runner thread must start");
}

/// While the app is open: claim and work runs, one at a time.
fn poll_forever(shared: &Shared) {
    // The origin that answers. It starts as the configured URL and follows
    // one same-site redirect (the apex domain redirects to `www`).
    let mut instance_url = shared.configured_url.clone();
    loop {
        if let Some(key) = shared.current_key() {
            if shared.recent_driver_state().is_ready() {
                work_queued_runs(shared, &key, &mut instance_url);
            }
        }
        shared.wait_for_next_poll();
    }
}

fn work_queued_runs(shared: &Shared, key: &StoredKey, instance_url: &mut String) {
    loop {
        let api = match HttpRunApi::new(instance_url, &key.secret) {
            Ok(api) => api,
            Err(e) => {
                eprintln!("[local-agent] could not make an HTTP client: {e}");
                return;
            }
        };
        let context = RunContext {
            runner_id: &shared.device_name,
            instance_url,
            runner_key: &key.secret,
            work_root: &shared.work_root,
            clock: &SystemClock,
        };
        match runner::work_next_run(&api, shared.driver.as_ref(), &context) {
            Ok(Some(outcome)) => {
                eprintln!("[local-agent] run {} ended {:?}", outcome.run_id, outcome.end);
            }
            Ok(None) => return,
            Err(ApiError::Moved { location }) => {
                match same_site_origin(&shared.configured_url, &location) {
                    Some(origin) if origin != *instance_url => *instance_url = origin,
                    _ => {
                        eprintln!("[local-agent] the app redirected to another site; not following");
                        return;
                    }
                }
            }
            Err(e) => {
                eprintln!("[local-agent] {e}");
                return;
            }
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
    use keychain::MemoryKeyStore;
    use testing::FakeDriver;

    fn shared(keys: MemoryKeyStore) -> Shared {
        shared_with(Arc::new(FakeDriver::replaying(Vec::new())), keys)
    }

    fn shared_with(driver: Arc<FakeDriver>, keys: MemoryKeyStore) -> Shared {
        Shared {
            driver,
            driver_state: Mutex::new(None),
            keys: Box::new(keys),
            key: Mutex::new(KeyState::NotLoaded),
            wake: Mutex::new(false),
            wake_signal: Condvar::new(),
            device_name: "Test Mac".to_owned(),
            configured_url: "https://exponential.im".to_owned(),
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

    /// The whole path against a real app and the real CLI, for the manual
    /// smoke before a release. It works every run queued for the key's
    /// Assistant, on the plan the CLI is signed in to.
    ///
    /// ```bash
    /// LOCAL_AGENT_SMOKE_URL=http://localhost:3000 \
    /// LOCAL_AGENT_SMOKE_KEY_FILE=/path/to/runner-key.txt \
    ///   cargo test live_smoke -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "needs a running app, a runner key in a file and a signed-in CLI"]
    fn live_smoke_works_the_queued_runs() {
        let url = std::env::var("LOCAL_AGENT_SMOKE_URL").expect("set LOCAL_AGENT_SMOKE_URL");
        let key_file = std::env::var("LOCAL_AGENT_SMOKE_KEY_FILE").expect("set LOCAL_AGENT_SMOKE_KEY_FILE");
        let secret = std::fs::read_to_string(key_file).expect("the key file must be readable");
        let root = testing::TestRoot::new("live-smoke");
        let driver = claude::ClaudeCode::default();
        assert!(driver.detect().is_ready(), "the CLI is not ready: {:?}", driver.detect());
        let api = HttpRunApi::new(&url, secret.trim()).unwrap();
        let context = RunContext {
            runner_id: "live-smoke",
            instance_url: url.trim_end_matches('/'),
            runner_key: secret.trim(),
            work_root: root.path(),
            clock: &SystemClock,
        };
        let mut worked = 0;
        while let Some(outcome) = runner::work_next_run(&api, &driver, &context).expect("the app must answer") {
            println!("run {} for \"{}\" ended {:?}", outcome.run_id, outcome.action_name, outcome.end);
            worked += 1;
        }
        println!("worked {worked} run(s)");
        assert!(std::fs::read_dir(root.path()).unwrap().next().is_none(), "a run directory was left behind");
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
