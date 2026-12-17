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
    /// The key, or `None` when this device was never set up. `Err` is a
    /// keychain that has an entry, or may have one, and did not give it.
    fn load(&self) -> Result<Option<StoredKey>, String>;
    fn store(&self, key: &StoredKey) -> Result<(), String>;
    /// Remove the key. Removing a key that is not there is not an error.
    fn forget(&self) -> Result<(), String>;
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
            // An entry this build cannot read is as good as no key: setting
            // the device up again replaces it, and asking again cannot help.
            Ok(stored) => Ok(serde_json::from_str(&stored)
                .inspect_err(|_| eprintln!("[local-agent] the keychain entry is not a runner key"))
                .ok()),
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

    fn forget(&self) -> Result<(), String> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("could not remove the key from the keychain: {e}")),
        }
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

    fn forget(&self) -> Result<(), String> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

/// A key store whose owner can refuse to let the key be read, for tests.
#[cfg(test)]
#[derive(Clone, Default)]
pub struct RefusableKeyStore(std::sync::Arc<Refusable>);

#[cfg(test)]
#[derive(Default)]
struct Refusable {
    keys: MemoryKeyStore,
    refused: std::sync::atomic::AtomicBool,
    loads: std::sync::atomic::AtomicUsize,
}

#[cfg(test)]
impl RefusableKeyStore {
    pub fn refuse(&self, refused: bool) {
        self.0.refused.store(refused, std::sync::atomic::Ordering::SeqCst);
    }

    /// How often the key was asked for.
    pub fn loads(&self) -> usize {
        self.0.loads.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[cfg(test)]
impl KeyStore for RefusableKeyStore {
    fn load(&self) -> Result<Option<StoredKey>, String> {
        self.0.loads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if self.0.refused.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("could not read the keychain: refused".to_owned());
        }
        self.0.keys.load()
    }

    fn store(&self, key: &StoredKey) -> Result<(), String> {
        self.0.keys.store(key)
    }

    fn forget(&self) -> Result<(), String> {
        self.0.keys.forget()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The real OS keychain, under an origin no shell is configured for. It
    /// writes one entry and removes it again.
    ///
    /// ```bash
    /// cargo test live_keychain -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "writes to and removes from the real OS keychain"]
    fn live_keychain_stores_loads_and_forgets() {
        let keys = OsKeychain::for_origin("https://local-agent-test.invalid");
        let key = StoredKey { key_id: "key_test".to_owned(), secret: "exp_agent_not_a_real_key".to_owned() };
        keys.forget().unwrap();
        assert_eq!(keys.load(), Ok(None));

        keys.store(&key).unwrap();
        assert_eq!(keys.load(), Ok(Some(key)));
        // Another origin's shell does not see it.
        assert_eq!(OsKeychain::for_origin("https://other.invalid").load(), Ok(None));

        keys.forget().unwrap();
        assert_eq!(keys.load(), Ok(None));
        // Forgetting twice is fine.
        keys.forget().unwrap();
    }

    #[test]
    fn debug_never_prints_the_secret() {
        let key = StoredKey { key_id: "key_1".to_owned(), secret: "exp_agent_secret".to_owned() };
        let printed = format!("{key:?}");
        assert!(printed.contains("key_1"));
        assert!(!printed.contains("exp_agent_secret"));
    }
}
