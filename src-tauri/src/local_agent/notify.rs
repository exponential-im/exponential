//! What the local agent tells the owner with a native notification, and how.
//!
//! Two things, each once: a run was picked up, and this device cannot work
//! runs. Everything else the owner reads on the Action itself.

use tauri_plugin_notification::NotificationExt;

use super::driver::{DriverInfo, DriverState};

/// One notification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub title: String,
    pub body: String,
}

pub trait Notifier: Send + Sync {
    fn notify(&self, notice: &Notice);
}

/// Sent from Rust, so the web page needs and gets no permission to notify.
pub struct NativeNotifier(pub tauri::AppHandle);

impl Notifier for NativeNotifier {
    fn notify(&self, notice: &Notice) {
        // The owner may have turned notifications off: that is not an error.
        if let Err(e) = self.0.notification().builder().title(&notice.title).body(&notice.body).show() {
            eprintln!("[local-agent] could not show a notification: {e}");
        }
    }
}

/// This device took a run.
pub fn run_picked_up(action_name: &str) -> Notice {
    Notice {
        title: "Your Assistant started work on this Mac".to_owned(),
        body: action_name.trim().to_owned(),
    }
}

/// The OS did not let the app read its runner key, so it takes no runs.
pub fn key_refused() -> Notice {
    Notice {
        title: "Your Assistant cannot work on this Mac".to_owned(),
        body: "This app was not allowed to read its key in the Keychain. Open Settings → AI assistant and click Try again."
            .to_owned(),
    }
}

/// This device holds a runner key and its CLI cannot work. `None` while the
/// driver is ready.
pub fn driver_not_ready(info: &DriverInfo, state: &DriverState) -> Option<Notice> {
    let body = match state {
        DriverState::Ready { .. } => return None,
        DriverState::NotInstalled => {
            format!("{} is not installed. Assigned work waits until it is.", info.display_name)
        }
        // The hint marks a command with backticks for Settings; a
        // notification shows plain text.
        DriverState::SignedOut => {
            format!("{} is signed out. {}", info.display_name, info.sign_in_hint.replace('`', ""))
        }
    };
    Some(Notice { title: "Your Assistant cannot work on this Mac".to_owned(), body })
}

#[cfg(test)]
mod tests {
    use super::*;

    const INFO: DriverInfo = DriverInfo {
        display_name: "Fake CLI",
        install_url: "https://example.test/install",
        sign_in_hint: "Run `fake` in Terminal and sign in.",
    };

    #[test]
    fn a_pickup_names_the_action() {
        let notice = run_picked_up("  Find a venue ");
        assert_eq!(notice.title, "Your Assistant started work on this Mac");
        assert_eq!(notice.body, "Find a venue");
    }

    #[test]
    fn a_driver_that_is_not_ready_says_why_in_plain_text() {
        let signed_out = driver_not_ready(&INFO, &DriverState::SignedOut).unwrap();
        assert_eq!(signed_out.title, "Your Assistant cannot work on this Mac");
        assert_eq!(signed_out.body, "Fake CLI is signed out. Run fake in Terminal and sign in.");

        let missing = driver_not_ready(&INFO, &DriverState::NotInstalled).unwrap();
        assert_eq!(missing.body, "Fake CLI is not installed. Assigned work waits until it is.");

        assert_eq!(driver_not_ready(&INFO, &DriverState::Ready { version: None }), None);
    }
}
