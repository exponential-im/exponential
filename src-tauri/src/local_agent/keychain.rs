//! Where the runner key lives on this device (CONTEXT.md: **Runner device**).
//!
//! The key is kept in the OS keychain, in an entry named after the one origin
//! this shell is configured to load. The page hands the secret over once and
//! never gets it back; nothing here writes it to a file or a log.

use serde::{Deserialize, Serialize};

/// The keychain service every entry of this shell sits under.
const SERVICE: &str = "im.exponential.beta.local-agent";

/// A runner key and the id the app knows it by.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredKey {
    /// The key's id in the app. Not a secret: it is what revoking takes.
    pub key_id: String,
    pub secret: String,
}

impl std::fmt::Debug for StoredKey {
    /// Redacted on purpose, so a stray `{:?}` cannot print the secret.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredKey")
            .field("key_id", &self.key_id)
            .field("secret", &"<redacted>")
            .finish()
    }
}

pub trait KeyStore: Send + Sync {
    fn load(&self) -> Result<Option<StoredKey>, String>;
    fn store(&self, key: &StoredKey) -> Result<(), String>;
}

/// The OS keychain entry for one origin.
pub struct OsKeychain {
    origin: String,
}

impl OsKeychain {
    /// `origin` is the shell's own configured origin, never one a page names.
    pub fn for_origin(origin: &str) -> Self {
        Self { origin: origin.to_owned() }
    }

    fn entry(&self) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, &self.origin).map_err(|e| format!("could not open the keychain: {e}"))
    }
}

impl KeyStore for OsKeychain {
    fn load(&self) -> Result<Option<StoredKey>, String> {
        match self.entry()?.get_password() {
            Ok(stored) => serde_json::from_str(&stored)
                .map(Some)
                .map_err(|_| "the keychain entry for the runner key is not readable".to_owned()),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("could not read the keychain: {e}")),
        }
    }

    fn store(&self, key: &StoredKey) -> Result<(), String> {
        let stored = serde_json::to_string(key).map_err(|e| e.to_string())?;
        self.entry()?
            .set_password(&stored)
            .map_err(|e| format!("could not write to the keychain: {e}"))
    }
}

/// A key store that lives in memory, for tests.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryKeyStore(pub std::sync::Mutex<Option<StoredKey>>);

#[cfg(test)]
impl KeyStore for MemoryKeyStore {
    fn load(&self) -> Result<Option<StoredKey>, String> {
        Ok(self.0.lock().unwrap().clone())
    }

    fn store(&self, key: &StoredKey) -> Result<(), String> {
        *self.0.lock().unwrap() = Some(key.clone());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_never_prints_the_secret() {
        let key = StoredKey { key_id: "key_1".to_owned(), secret: "exp_agent_secret".to_owned() };
        let printed = format!("{key:?}");
        assert!(printed.contains("key_1"));
        assert!(!printed.contains("exp_agent_secret"));
    }
}
