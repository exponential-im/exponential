//! Which session of the CLI holds each conversation on this device.
//!
//! A conversation's next turn goes on in the session that has the earlier
//! ones, so the CLI does not read the whole conversation again and still knows
//! what its tools answered. The app's server never gets this list.
//!
//! The file holds ids only, no text. Losing it costs a conversation its
//! session, and the next turn then starts a new one with what was said so far.

use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// How many conversations the list keeps. The ones not used for the longest
/// time go first.
const MAX_CONVERSATIONS: usize = 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Held {
    conversation_id: String,
    session_id: String,
}

pub struct ChatSessions {
    file: PathBuf,
    /// The last used conversation is at the end.
    held: Mutex<VecDeque<Held>>,
}

impl ChatSessions {
    /// Read the list at `file`. A list that is missing or damaged is empty.
    pub fn open(file: PathBuf) -> Self {
        let held = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self { file, held: Mutex::new(held) }
    }

    pub fn session_of(&self, conversation_id: &str) -> Option<String> {
        self.held
            .lock()
            .expect("chat sessions mutex poisoned")
            .iter()
            .find(|held| held.conversation_id == conversation_id)
            .map(|held| held.session_id.clone())
    }

    pub fn remember(&self, conversation_id: &str, session_id: &str) {
        self.change(|held| {
            held.retain(|one| one.conversation_id != conversation_id);
            held.push_back(Held { conversation_id: conversation_id.to_owned(), session_id: session_id.to_owned() });
            while held.len() > MAX_CONVERSATIONS {
                held.pop_front();
            }
        });
    }

    pub fn forget(&self, conversation_id: &str) {
        self.change(|held| held.retain(|one| one.conversation_id != conversation_id));
    }

    fn change(&self, change: impl FnOnce(&mut VecDeque<Held>)) {
        let mut held = self.held.lock().expect("chat sessions mutex poisoned");
        change(&mut held);
        // Not a reason to fail a turn: the answer is there, only the next
        // start of the app will not know the session.
        if let Err(e) = write_whole(&self.file, &*held) {
            eprintln!("[local-agent] could not keep the list of conversations: {e}");
        }
    }
}

/// Write the file beside the old one and swap them, so a crash leaves one of
/// the two and never half a file.
fn write_whole(file: &Path, held: &VecDeque<Held>) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let fresh = file.with_extension("json.new");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(&fresh)?;
    out.write_all(&serde_json::to_vec(held)?)?;
    out.sync_all()?;
    std::fs::rename(&fresh, file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_agent::testing::TestRoot;

    #[test]
    fn a_session_is_still_known_after_a_restart() {
        let root = TestRoot::new("sessions");
        let file = root.path().join("deeper/chat-sessions.json");
        let sessions = ChatSessions::open(file.clone());
        assert_eq!(sessions.session_of("conv_1"), None);

        sessions.remember("conv_1", "s_1");
        sessions.remember("conv_2", "s_2");
        sessions.remember("conv_1", "s_3");
        sessions.forget("conv_2");

        let reopened = ChatSessions::open(file.clone());
        assert_eq!(reopened.session_of("conv_1").as_deref(), Some("s_3"));
        assert_eq!(reopened.session_of("conv_2"), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn a_damaged_list_is_an_empty_one() {
        let root = TestRoot::new("sessions-damaged");
        let file = root.path().join("chat-sessions.json");
        std::fs::write(&file, "{ not a list").unwrap();

        let sessions = ChatSessions::open(file);
        assert_eq!(sessions.session_of("conv_1"), None);
        sessions.remember("conv_1", "s_1");
        assert_eq!(sessions.session_of("conv_1").as_deref(), Some("s_1"));
    }

    #[test]
    fn the_conversation_not_used_for_the_longest_time_goes_first() {
        let root = TestRoot::new("sessions-full");
        let file = root.path().join("chat-sessions.json");
        let full: VecDeque<Held> = (0..MAX_CONVERSATIONS)
            .map(|n| Held { conversation_id: format!("conv_{n}"), session_id: "s".to_owned() })
            .collect();
        std::fs::write(&file, serde_json::to_vec(&full).unwrap()).unwrap();
        let sessions = ChatSessions::open(file);

        sessions.remember("conv_0", "s");
        sessions.remember("one_more", "s");

        assert!(sessions.session_of("conv_0").is_some(), "it was just used");
        assert!(sessions.session_of("conv_1").is_none());
        assert!(sessions.session_of("one_more").is_some());
    }
}
